import { afterEach, describe, expect, it, vi } from 'vitest';
import { reconstructRichDom, splitTokenizedIntoSegments, tokenizeParagraph } from '../../src/content/rich-text';
import { WEBPAGE_INJECTED_CSS } from '../../src/content/renderer';

function paragraph() {
  const p = document.createElement('p');
  p.append('That is a banger! ');
  document.body.append(p);
  return p;
}

function image(parent: Element, alt: string) {
  const img = document.createElement('img');
  img.src = '/channel.png';
  img.alt = alt;
  parent.append(img);
  return img;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('translated inline graphics', () => {
  it('keeps consecutive YouTube emotes sized by source-only CSS through segmentation and source hiding', () => {
    const css = document.createElement('style');
    css.textContent = `${WEBPAGE_INJECTED_CSS}
      #comment > .yt-core-attributed-string__image-element { width: 19px; height: 18px; vertical-align: -3px; display: inline; }
      .margin-trans-root img { width: 160px !important; display: block !important; }`;
    document.body.append(css);
    const p = paragraph();
    p.id = 'comment';
    p.style.whiteSpace = 'pre-wrap';
    for (const alt of ['😭', '😭', ':channel_hype:']) {
      const img = image(p, alt);
      img.className = 'yt-core-attributed-string__image-element';
      img.setAttribute('onerror', 'evil()');
    }
    p.append('\n\nAnother long paragraph for this comment.');
    const [segment] = splitTokenizedIntoSegments(tokenizeParagraph(p), { softMaxChars: 24, hardMaxChars: 60 });
    p.removeAttribute('id');
    p.hidden = true;
    const result = reconstructRichDom('真棒！<m0/><m1></m1><m2/>', segment, document);
    expect(result.fallbackPlain).toBe(false);
    const root = document.createElement('span');
    root.className = 'margin-trans-root margin-trans-block';
    root.dataset.marginInjected = 'true';
    root.append(result.fragment);
    document.body.append(root);
    const clones = [...root.querySelectorAll('img')];
    expect(clones.map(img => img.alt)).toEqual(['😭', '😭', ':channel_hype:']);
    for (const img of clones) {
      expect(img.getAttribute('src')).toBe('/channel.png');
      expect(img.hasAttribute('onerror')).toBe(false);
      expect(img.style.getPropertyPriority('width')).toBe('important');
      const style = getComputedStyle(img);
      expect(style.width).toBe('19px');
      expect(style.height).toBe('18px');
      expect(style.verticalAlign).toBe('-3px');
      expect(style.display).toBe('inline');
    }
    expect(p.querySelector('img')?.hasAttribute('style')).toBe(false);
  });

  it('uses the rendered box for a parent-sized SVG in shadow DOM, including marker fallback', () => {
    const p = paragraph();
    const shadow = document.createElement('div').attachShadow({ mode: 'open' });
    document.body.append(shadow.host);
    shadow.append(p);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 128 96');
    svg.style.cssText = 'vertical-align: middle; position: fixed;';
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 27.5, 21));
    p.append(svg);
    const result = reconstructRichDom('图标<m0/><m9>', tokenizeParagraph(p), document);
    expect(result.fallbackPlain).toBe(true);
    const clone = result.fragment.querySelector('svg')!;
    expect(clone.style.width).toBe('27.5px');
    expect(clone.style.height).toBe('21px');
    expect(clone.style.position).toBe('');
    expect(clone.getAttribute('viewBox')).toBe('0 0 128 96');
  });

  it('limits oversized emotes and unsized SVG icons inside atomic wrappers without copying source styles', () => {
    const p = paragraph();
    const wrapper = document.createElement('span');
    wrapper.setAttribute('translate', 'no');
    p.append(wrapper);
    const img = image(wrapper, ':hype:');
    img.style.cssText = 'width: 160px; height: 160px; position: absolute;';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('inline-icon');
    wrapper.append(svg);
    const { fragment } = reconstructRichDom('真棒！<m0/>', tokenizeParagraph(p), document);
    const clone = fragment.querySelector('img')!;
    expect(clone.style.maxHeight).toBe('1em');
    expect(clone.style.position).toBe('');
    expect(fragment.querySelector('svg')?.style.width).toBe('1em');
  });

  it('bounds unmeasured emoji, respects custom dimensions and leaves photos and hidden nodes alone', () => {
    const p = paragraph();
    image(p, '😂');
    image(p, ':party:').className = 'emoji';
    const custom = image(p, ':wide:');
    custom.width = 36;
    custom.height = 24;
    const photo = image(p, 'Landscape');
    photo.width = 800;
    photo.height = 600;
    image(p, 'Lazy photo');
    image(p, '😭').style.display = 'none';
    const tokens = tokenizeParagraph(p);
    const { fragment } = reconstructRichDom(tokens.text, tokens, document);
    const [twemoji, emote, wide, large, lazy, hidden] = [...fragment.querySelectorAll('img')];
    expect(twemoji.style.maxHeight).toBe('1em');
    expect(emote.style.width).toBe('1em');
    expect(emote.style.display).toBe('inline-block');
    expect(wide.style.width).toBe('36px');
    expect(wide.style.height).toBe('24px');
    expect(large.width).toBe(800);
    expect(large.hasAttribute('style')).toBe(false);
    expect(lazy.hasAttribute('style')).toBe(false);
    expect(hidden.style.display).toBe('none');
  });
});
