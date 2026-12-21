#!/usr/bin/env node
// Controlla le ricette prima di pubblicare: riferimenti agli alimenti,
// unità convertibili e metriche, segnaposto {{alimento}} nei passaggi,
// campi obbligatori, foto (nome, dimensioni, peso).
// Esce con codice 1 se trova errori (utile in una GitHub Action).

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toGrams, MASS_G, VOLUME_ML, OPEN_UNITS, NON_METRIC_ML } from '../assets/js/lib/units.js';
import { flatIngredients, MACRO_KEYS } from '../assets/js/lib/nutrition.js';
import { LANGS, DEFAULT_LANG } from '../assets/js/lib/i18n.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const recipesDir = join(root, 'data', 'recipes');
const foods = JSON.parse(await readFile(join(root, 'data', 'foods.json'), 'utf8')).foods;

const errors = [];
const warnings = [];

/* --- misure casalinghe --- */
// Le quantità vanno in grammi (o ml per i liquidi): niente cucchiai, tazze, bicchieri.
const SPOON_WORD = /cucchiai|cucchiain|tazz[aei]|tazzin[ae]|bicchier[ei]/i;
// Nei testi la parola può indicare l'attrezzo ("mescola con un cucchiaio"): è un
// errore solo se ha davanti una quantità e dietro "di …" ("½ cucchiaino di sale").
const SPOON_QTY = new RegExp(
  String.raw`(?:\d+(?:[.,]\d+)?|[½¼¾⅓⅔]|\bmezz[oa]|\bun[oa]?|\bpaio|\bqualche|\balcun[ie])\s*` +
  String.raw`(?:di\s+)?(?:cucchiai(?:o|ni|no)?|cucchiaini?|tazz(?:a|e|ina|ine)|bicchier[ei])\s+(?:di\s|d['’]|del)`,
  'i'
);

function checkText(value, where) {
  for (const [lang, text] of Object.entries(value ?? {})) {
    const match = typeof text === 'string' && text.match(SPOON_QTY);
    if (match) errors.push(`${where} (${lang}): «${match[0].trim()}…» — scrivi la quantità in g o ml`);
  }
}

function suggestGrams(item, food) {
  const ml = item.qty * NON_METRIC_ML[item.unit];
  const g = ml * (food?.density ?? 1);
  return `${item.qty} ${item.unit} ≈ ${Math.round(g * 2) / 2} g`;
}

/* --- foto --- */
const MAX_SIDE = 1600;           // px, lato lungo
const MAX_BYTES = 450 * 1024;    // una 1600 px a qualità 80 sta ben sotto

/** Larghezza e altezza di un JPEG leggendo il primo marcatore SOF. */
function jpegSize(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    const isSOF = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSOF) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

const usedImages = new Set();
async function checkImage(path, expectedName, where) {
  if (!path) return;
  usedImages.add(path);
  const name = path.split('/').pop();
  if (!path.startsWith('assets/img/recipes/')) errors.push(`${where}: la foto va in assets/img/recipes/ (${path})`);
  if (expectedName && name !== expectedName) errors.push(`${where}: il file si deve chiamare ${expectedName} (è ${name})`);
  if (!/\.jpe?g$/i.test(name)) errors.push(`${where}: usa un JPEG (${name})`);

  let buf;
  try { buf = await readFile(join(root, path)); } catch {
    errors.push(`${where}: foto mancante ${path}`);
    return;
  }
  const size = jpegSize(buf);
  if (!size) { errors.push(`${where}: ${name} non è un JPEG leggibile`); return; }
  const side = Math.max(size.width, size.height);
  if (side > MAX_SIDE) {
    errors.push(`${where}: ${name} è ${size.width}×${size.height}, il lato lungo deve stare entro ${MAX_SIDE} px`);
  }
  if (buf.length > MAX_BYTES) {
    errors.push(`${where}: ${name} pesa ${Math.round(buf.length / 1024)} KB, oltre ${MAX_BYTES / 1024} KB: riesportala in JPEG qualità 80`);
  }
}

/* --- database alimenti --- */
for (const [id, food] of Object.entries(foods)) {
  if (!/^[a-z0-9-]+$/.test(id)) errors.push(`foods.json · id non valido: "${id}"`);
  if (!food.name?.[DEFAULT_LANG]) errors.push(`foods.json · ${id}: manca name.${DEFAULT_LANG}`);
  for (const key of MACRO_KEYS) {
    if (typeof food.per100g?.[key] !== 'number') warnings.push(`foods.json · ${id}: ${key} mancante`);
  }
  for (const lang of LANGS) {
    if (!food.name?.[lang]) warnings.push(`foods.json · ${id}: nome mancante in "${lang}"`);
  }
  for (const unit of Object.keys(food.units ?? {})) {
    if (Object.hasOwn(NON_METRIC_ML, unit)) errors.push(`foods.json · ${id}: unità non metrica "${unit}"`);
  }
}

/* --- ricette --- */
const files = (await readdir(recipesDir)).filter((f) => f.endsWith('.json') && f !== 'index.json');
if (!files.length) warnings.push('nessuna ricetta in data/recipes/');

for (const file of files) {
  const label = `data/recipes/${file}`;
  let recipe;
  try {
    recipe = JSON.parse(await readFile(join(recipesDir, file), 'utf8'));
  } catch (error) {
    errors.push(`${label} · JSON non valido: ${error.message}`);
    continue;
  }

  const expected = `${recipe.slug}.json`;
  if (!recipe.slug) errors.push(`${label} · manca "slug"`);
  else if (expected !== file) errors.push(`${label} · lo slug non combacia col nome file (atteso ${expected})`);
  if (!recipe.title?.[DEFAULT_LANG]) errors.push(`${label} · manca title.${DEFAULT_LANG}`);
  if (!recipe.yield?.count) errors.push(`${label} · manca yield.count`);
  if (!recipe.steps?.length) errors.push(`${label} · nessun passaggio`);

  const items = flatIngredients(recipe);
  if (!items.length) errors.push(`${label} · nessun ingrediente`);

  for (const item of items) {
    if (!foods[item.food]) {
      errors.push(`${label} · alimento sconosciuto: "${item.food}" (aggiungilo a foods.json)`);
      continue;
    }
    const unit = item.unit;
    if (Object.hasOwn(NON_METRIC_ML, unit)) {
      errors.push(`${label} · ${item.food}: unità non metrica "${unit}" — usa g o ml (${suggestGrams(item, foods[item.food])})`);
      continue;
    }
    for (const field of ['label', 'note']) {
      for (const [lang, text] of Object.entries(item[field] ?? {})) {
        if (SPOON_WORD.test(text)) {
          errors.push(`${label} · ${item.food}: ${field}.${lang} cita cucchiai/tazze/bicchieri («${text}») — la quantità va in g o ml`);
        }
      }
    }
    const known =
      !unit ||
      unit === 'pz' ||
      OPEN_UNITS.has(unit) ||
      Object.hasOwn(MASS_G, unit) ||
      Object.hasOwn(VOLUME_ML, unit) ||
      Object.hasOwn(foods[item.food].units ?? {}, unit);
    if (!known) errors.push(`${label} · unità non riconosciuta "${unit}" per ${item.food}`);

    const { grams, exact, issue } = toGrams(item, foods[item.food]);
    if (grams == null && issue !== 'open-quantity') {
      warnings.push(`${label} · ${item.food}: non convertibile in grammi (${issue}) → escluso dalle macro`);
    } else if (!exact) {
      warnings.push(`${label} · ${item.food}: conversione stimata (${issue})`);
    }
  }

  for (const [i, step] of (recipe.steps ?? []).entries()) {
    for (const lang of LANGS) {
      const text = step.text?.[lang];
      if (!text) continue;
      for (const match of text.matchAll(/\{\{([a-z0-9-]+)(?:#(\d+))?\}\}/gi)) {
        const [, food, nth] = match;
        const count = items.filter((item) => item.food === food).length;
        const wanted = Number(nth) || 1;
        if (!count) errors.push(`${label} · passaggio ${i + 1} (${lang}): {{${food}}} non è tra gli ingredienti`);
        else if (wanted > count) {
          errors.push(`${label} · passaggio ${i + 1} (${lang}): {{${food}#${wanted}}} ma ci sono ${count} occorrenze`);
        }
      }
    }
    if (!step.text?.[DEFAULT_LANG]) errors.push(`${label} · passaggio ${i + 1}: manca text.${DEFAULT_LANG}`);
    checkText(step.text, `${label} · passaggio ${i + 1}`);
  }
  for (const [i, note] of (recipe.notes ?? []).entries()) checkText(note.text, `${label} · nota ${i + 1}`);
  checkText(recipe.summary, `${label} · summary`);

  await checkImage(recipe.image, recipe.slug && `${recipe.slug}.jpg`, `${label} · image`);
  for (const [i, shot] of (recipe.gallery ?? []).entries()) {
    await checkImage(shot.image, recipe.slug && `${recipe.slug}-passaggi-${i + 1}.jpg`, `${label} · gallery ${i + 1}`);
    checkText(shot.caption, `${label} · gallery ${i + 1}`);
  }

  for (const lang of LANGS) {
    if (lang === DEFAULT_LANG) continue;
    if (!recipe.title?.[lang]) warnings.push(`${label} · traduzione "${lang}" assente`);
  }
}

/* --- foto non usate --- */
// Finiscono comunque nella copia offline: o si collegano a una ricetta o si tolgono.
const imgDir = join(root, 'assets', 'img', 'recipes');
for (const name of await readdir(imgDir)) {
  const path = `assets/img/recipes/${name}`;
  if (!usedImages.has(path)) errors.push(`${path}: foto non usata da nessuna ricetta`);
  else if ((await stat(join(imgDir, name))).size === 0) errors.push(`${path}: file vuoto`);
}

/* --- report --- */
for (const line of warnings) console.log(`  avviso  ${line}`);
for (const line of errors) console.error(`  errore  ${line}`);

console.log(`\n${files.length} ricette · ${Object.keys(foods).length} alimenti · ${errors.length} errori · ${warnings.length} avvisi`);
process.exit(errors.length ? 1 : 0);
