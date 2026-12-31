import { describe, expect, test } from 'vitest';
import { assertLayerOrderInHtml } from './build-frontend.mjs';

const LAYER_STYLE = '<style>@layer reset, legacy, tokens, primitives, layouts, features;</style>';
const STYLESHEET_LINK = '<link rel="stylesheet" crossorigin href="/assets/index-abc123.css">';

describe('assertLayerOrderInHtml', () => {
  test('passes when the full @layer declaration is the first <style> before stylesheet links', () => {
    const html = [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="UTF-8" />',
      `    ${LAYER_STYLE}`,
      `    ${STYLESHEET_LINK}`,
      '  </head>',
      '  <body><div id="root"></div></body>',
      '</html>',
    ].join('\n');

    expect(() => assertLayerOrderInHtml(html)).not.toThrow();
  });

  test('passes when the @layer declaration is minified and there are no stylesheet links', () => {
    const html = '<head><style>@layer reset,legacy,tokens,primitives,layouts,features;</style></head>';
    expect(() => assertLayerOrderInHtml(html)).not.toThrow();
  });

  test('throws when the @layer declaration is missing', () => {
    const html = `<head>${STYLESHEET_LINK}</head>`;
    expect(() => assertLayerOrderInHtml(html)).toThrow(/must declare.*@layer reset/i);
  });

  test('throws when the @layer declaration only appears inside an HTML comment', () => {
    const html = `<head><!-- ${LAYER_STYLE} -->${STYLESHEET_LINK}</head>`;
    expect(() => assertLayerOrderInHtml(html)).toThrow(/must declare.*@layer reset/i);
  });

  test('throws when the @layer declaration appears after a stylesheet link', () => {
    const html = `<head>${STYLESHEET_LINK}\n${LAYER_STYLE}</head>`;
    expect(() => assertLayerOrderInHtml(html)).toThrow(/before the first <link rel="stylesheet">/i);
  });

  test('throws when another <style> element precedes the @layer declaration', () => {
    const html = `<head><style>body { margin: 0; }</style>\n${LAYER_STYLE}\n${STYLESHEET_LINK}</head>`;
    expect(() => assertLayerOrderInHtml(html)).toThrow(/very first <style> element/i);
  });
});
