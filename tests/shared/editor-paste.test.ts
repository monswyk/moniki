// @vitest-environment jsdom
/**
 * Card 27 — unit coverage of the paste cleanup itself (the fixture-level
 * editor round-trips live in tests/web/paste-cleanup.test.tsx):
 * removal rules, link protocols, table spans, the source-specific mappings
 * and idempotence over the schema's own markup.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanPasteHtml } from '../../src/shared/editor/paste/cleanHtml.js';

function fixture(name: string): string {
  return readFileSync(join(process.cwd(), 'tests', 'fixtures', 'paste', `${name}.html`), 'utf8');
}

describe('cleanPasteHtml — removal rules', () => {
  it('removes script, style and meta', () => {
    const cleaned = cleanPasteHtml(
      '<p>keep</p><script>alert(1)</script><style>p { color: red; }</style><meta charset="utf-8">',
    );
    expect(cleaned).toBe('<p>keep</p>');
  });

  it('removes style, class, id and event handler attributes', () => {
    const cleaned = cleanPasteHtml(
      '<p style="color:red" class="body" id="x1" onclick="steal()" lang="en">text</p>',
    );
    expect(cleaned).toBe('<p>text</p>');
  });

  it('removes empty spans and fonts', () => {
    const cleaned = cleanPasteHtml('<p>a<span class="w"></span><font face="x"></font>b</p>');
    expect(cleaned).toBe('<p>ab</p>');
  });

  it('drops Office conditional comments and namespace markers', () => {
    const cleaned = cleanPasteHtml(
      '<p>visible<!--[if gte mso 9]><xml><w:View>Print</w:View></xml><![endif]--><o:p>tail</o:p></p>',
    );
    expect(cleaned).toBe('<p>visibletail</p>');
    expect(cleaned).not.toContain('Print');
    // Namespace containers themselves never survive; their content stays.
    const boxed = cleanPasteHtml('<w:drawbox><p>chart</p></w:drawbox>');
    expect(boxed).toBe('<p>chart</p>');
  });

  it('keeps table cells with their colspan and rowspan', () => {
    const cleaned = cleanPasteHtml(
      '<table><thead><tr><th colspan="2">Head</th></tr></thead>' +
        '<tbody><tr><td rowspan="2" style="padding:4px">Cell</td><td>x</td></tr>' +
        '<tr><td>y</td></tr></tbody></table>',
    );
    expect(cleaned).toBe(
      '<table><thead><tr><th colspan="2">Head</th></tr></thead>' +
        '<tbody><tr><td rowspan="2">Cell</td><td>x</td></tr><tr><td>y</td></tr></tbody></table>',
    );
  });
});

describe('cleanPasteHtml — links', () => {
  it('drops javascript: and data: links but keeps their text', () => {
    const cleaned = cleanPasteHtml(
      '<p><a href="javascript:alert(1)">go</a> <a href="data:text/html,x">d</a></p>',
    );
    expect(cleaned).toBe('<p>go d</p>');
  });

  it('drops mailto-less protocols other than http(s)/mailto', () => {
    const cleaned = cleanPasteHtml('<p><a href="ftp://example.com/f">f</a></p>');
    expect(cleaned).toBe('<p>f</p>');
  });

  it('keeps http(s) and mailto links', () => {
    const cleaned = cleanPasteHtml(
      '<p><a href="https://example.com" target="_blank">s</a> <a href="mailto:a@b.c">m</a></p>',
    );
    expect(cleaned).toBe('<p><a href="https://example.com">s</a> <a href="mailto:a@b.c">m</a></p>');
  });
});

describe('cleanPasteHtml — block mapping', () => {
  it('maps h5/h6 to h4', () => {
    expect(cleanPasteHtml('<h5>a</h5><h6>b</h6>')).toBe('<h4>a</h4><h4>b</h4>');
  });

  it('keeps the bpmn block with its XML source in the data attribute (card D5)', () => {
    const cleaned = cleanPasteHtml(
      '<div class="editor-bpmn" data-xml="&lt;bpmn:definitions id=&quot;d&quot;&gt;' +
        '&lt;/bpmn:definitions&gt;"><pre><code class="language-xml">' +
        '&lt;bpmn:definitions id="d">&lt;/bpmn:definitions&gt;</code></pre></div>',
    );
    expect(cleaned).toContain('class="editor-bpmn"');
    expect(cleaned).toContain(
      'data-xml="&lt;bpmn:definitions id=&quot;d&quot;&gt;&lt;/bpmn:definitions&gt;"',
    );
    expect(cleaned).toContain('<code class="language-xml">');
  });

  it('turns unknown blocks holding inline content into paragraphs', () => {
    expect(cleanPasteHtml('<section>inline only</section>')).toBe('<p>inline only</p>');
  });

  it('unwraps unknown blocks that contain block children', () => {
    expect(cleanPasteHtml('<section><h2>t</h2><p>b</p></section>')).toBe('<h2>t</h2><p>b</p>');
  });

  it('derives strong/em from inline font-weight and font-style', () => {
    expect(
      cleanPasteHtml(
        '<p><span style="font-weight:bold">b</span><span style="FONT-STYLE: ITALIC">i</span></p>',
      ),
    ).toBe('<p><strong>b</strong><em>i</em></p>');
    expect(cleanPasteHtml('<p style="font-weight:700">whole line</p>')).toBe(
      '<p><strong>whole line</strong></p>',
    );
    expect(cleanPasteHtml('<p><b style="mso-bidi-font-weight:normal">is bold</b></p>')).toBe(
      '<p><b>is bold</b></p>',
    );
  });
});

describe('cleanPasteHtml — source-specific mappings', () => {
  it('maps Word heading styles MsoHeading1…4 and "Heading 1…4"', () => {
    expect(cleanPasteHtml('<p class="MsoHeading4">a</p><p class="Heading 2">b</p>')).toBe(
      '<h4>a</h4><h2>b</h2>',
    );
  });

  it('groups Word list paragraphs, honouring mso-list level and markers', () => {
    const cleaned = cleanPasteHtml(
      '<p class="MsoListParagraph" style="mso-list:l0 level1 lfo1"><span>·</span><span>one</span></p>' +
        '<p class="MsoListParagraph" style="mso-list:l0 level2 lfo1"><span>o&nbsp;</span><span>deep</span></p>' +
        '<p class="MsoListParagraph" style="mso-list:l1 level1 lfo1"><span>1.&nbsp;</span><span>first</span></p>',
    );
    expect(cleaned).toBe('<ul><li>one<ul><li>deep</li></ul></li></ul><ol><li>first</li></ol>');
  });

  it('ignores plain MsoListParagraph-free paragraphs for list grouping', () => {
    expect(cleanPasteHtml('<p class="MsoNormal">plain</p>')).toBe('<p>plain</p>');
  });

  it('maps Confluence information macros to panel kinds', () => {
    const cleaned = cleanPasteHtml(
      '<div class="confluence-information-macro-warning conf-macro"><div class="confluence-information-macro-body"><p>careful</p></div></div>' +
        '<div class="confluence-information-macro-tip"><p>hint</p></div>',
    );
    expect(cleaned).toBe(
      '<div class="editor-panel" data-kind="warning"><p>careful</p></div>' +
        '<div class="editor-panel" data-kind="success"><p>hint</p></div>',
    );
  });

  it('maps Confluence expands, status macros and code panels', () => {
    expect(
      cleanPasteHtml(
        '<div class="expand-container"><div class="expand-control">T<span class="expand-control-icon">+</span></div><div class="expand-content"><p>c</p></div></div>',
      ),
    ).toBe(
      '<details class="editor-details" open="true"><summary>T</summary><div class="editor-details__body"><p>c</p></div></details>',
    );
    expect(
      cleanPasteHtml(
        '<p><span class="status-macro aui-lozenge aui-lozenge-error">Broken</span></p>',
      ),
    ).toBe('<p><span class="editor-status" data-color="red">Broken</span></p>');
    expect(
      cleanPasteHtml(
        '<pre class="syntaxhighlighter-pre" data-syntaxhighlighter-params="brush: sql">select 1;</pre>',
      ),
    ).toBe('<pre><code class="language-sql">select 1;</code></pre>');
  });

  it('maps Confluence task lists (checkbox state included)', () => {
    const cleaned = cleanPasteHtml(
      '<ul class="confluence-task-list"><li><div class="content-wrapper"><input type="checkbox" checked><span>done</span></div></li>' +
        '<li><div class="content-wrapper"><input type="checkbox"><span>open</span></div></li></ul>',
    );
    expect(cleaned).toBe(
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>done</p></li>' +
        '<li data-type="taskItem" data-checked="false"><p>open</p></li></ul>',
    );
  });

  it('removes the Google Docs internal-guid wrapper and keeps its content', () => {
    expect(
      cleanPasteHtml(
        '<b style="font-weight: normal;" id="docs-internal-guid-abcd"><p>inside</p></b>',
      ),
    ).toBe('<p>inside</p>');
  });

  it('keeps data: image sources for the upload flow and external urls as-is', () => {
    const cleaned = cleanPasteHtml(
      '<p><img src="data:image/png;base64,AAAA" alt="p"><img src="https://example.com/a.png"></p>',
    );
    expect(cleaned).toContain('src="data:image/png;base64,AAAA"');
    expect(cleaned).toContain('src="https://example.com/a.png"');
  });
});

describe('cleanPasteHtml — idempotence', () => {
  const schemaMarkup = [
    '<div class="editor-panel" data-kind="note"><p>x</p></div>',
    '<details class="editor-details" open="true"><summary>s</summary><div class="editor-details__body"><p>x</p></div></details>',
    '<p><span class="editor-status" data-color="blue">Live</span></p>',
    '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>x</p></li></ul>',
    '<figure class="editor-image" data-block-id="01abc"><img src="/api/attachments/a1/f.png" alt="f" loading="lazy" width="320"><figcaption>cap</figcaption></figure>',
    '<pre><code class="language-ts">const x = 1;</code></pre>',
    '<p><a href="/page/x" data-attachment-id="a1" data-block-id="01abd">chip</a></p>',
    '<div data-pm-slice="1 1 []"><p>copied selection</p></div>',
  ];

  for (const [index, markup] of schemaMarkup.entries()) {
    it(`schema markup #${String(index)} survives a second cleanup round`, () => {
      expect(cleanPasteHtml(cleanPasteHtml(markup))).toBe(cleanPasteHtml(markup));
    });
  }

  for (const name of ['word-formatted', 'confluence-macros', 'google-docs', 'browser-plain']) {
    it(`${name} stays stable under a second cleanup round`, () => {
      const once = cleanPasteHtml(fixture(name));
      expect(cleanPasteHtml(once)).toBe(once);
    });
  }
});
