import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGeminiResult, parseImage } from '../src/services/gemini.service';

const positive = {
  status: 'match',
  confidence: 95,
  nameMatch: true,
  descriptionMatch: true,
  variantMatch: true,
  detectedObject: 'Blue headphones',
  explanation: 'Blue headphones are visible.',
};

test('Gemini approval requires all applicable checks and sufficient confidence', () => {
  const parse = (change: object, variant = true) =>
    parseGeminiResult(JSON.stringify({ ...positive, ...change }), variant).status;
  assert.equal(parse({}), 'match');
  assert.equal(parse({ variantMatch: false }), 'mismatch');
  assert.equal(parse({ nameMatch: false }), 'mismatch');
  assert.equal(parse({ descriptionMatch: false }), 'mismatch');
  assert.equal(parse({ variantMatch: null }), 'uncertain');
  assert.equal(parse({ confidence: 70 }), 'uncertain');
  assert.equal(parse({ status: 'uncertain' }), 'uncertain');
  assert.equal(parse({ variantMatch: null }, false), 'match');
  assert.throws(() => parse({ nameMatch: 'true' }), /Invalid image verification result/);
  assert.throws(() => parseGeminiResult('{', true), SyntaxError);
});

test('rejects mislabeled and oversized image bytes before using Gemini', () => {
  assert.throws(() => parseImage('bm90LWltYWdl', 'image/png'), /JPEG, PNG or WebP/);
  assert.throws(() => parseImage('A'.repeat(4_000_004), 'image/jpeg'), /up to 3 MB/);
  assert.throws(() => parseImage('%%%=', 'image/jpeg'), /valid image/);
});
