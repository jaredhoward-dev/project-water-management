// The shared decoders for the files people pick (docs/ui.md § Text files people load).
import { describe, expect, it } from 'vitest';
import { decodeJsonFile, decodeTextFile, decodeXmlFile, TextFileError } from './decode';

const enc = (t: string) => new TextEncoder().encode(t);
/** "Rösch" and "m³/a" as Windows-1252 bytes: ö = 0xF6, ³ = 0xB3. */
const cp1252 = (before: string, after = '') => Uint8Array.of(...enc(`${before}R`), 0xf6, ...enc('sch m'), 0xb3, ...enc(`/a${after}`));
const utf16le = (t: string) => Uint8Array.of(0xff, 0xfe, ...[...t].flatMap((c) => [c.charCodeAt(0), 0]));
const utf16be = (t: string) => Uint8Array.of(0xfe, 0xff, ...[...t].flatMap((c) => [0, c.charCodeAt(0)]));

describe('decodeTextFile: a table file Excel or another Windows tool saved', () => {
	it('reads UTF-8 as UTF-8, with or without a BOM (positive control)', () => {
		expect(decodeTextFile(enc('holder\nRösch Boerdery, m³/a'))).toBe('holder\nRösch Boerdery, m³/a');
		expect(decodeTextFile(Uint8Array.of(0xef, 0xbb, 0xbf, ...enc('a,b')))).toBe('a,b');
	});

	it('reads bytes that are not UTF-8 as Windows-1252, never as U+FFFD', () => {
		const bytes = cp1252('holder\n');
		expect(new TextDecoder().decode(bytes)).toContain('�');
		expect(decodeTextFile(bytes)).toBe('holder\nRösch m³/a');
	});

	it('reads a UTF-16 file by its BOM', () => {
		expect(decodeTextFile(utf16le('a;ö'))).toBe('a;ö');
		expect(decodeTextFile(utf16be('a;ö'))).toBe('a;ö');
	});
});

describe('decodeJsonFile: JSON is UTF-8 (RFC 8259 § 8.1), so anything else is refused, not guessed', () => {
	it('reads UTF-8, with or without a BOM, and UTF-16 by its BOM (Notepad’s “Unicode”)', () => {
		expect(decodeJsonFile(enc('{"name":"Rösch"}'))).toBe('{"name":"Rösch"}');
		expect(decodeJsonFile(Uint8Array.of(0xef, 0xbb, 0xbf, ...enc('{}')))).toBe('{}');
		expect(decodeJsonFile(utf16le('{"a":"ö"}'))).toBe('{"a":"ö"}');
	});

	it('refuses bytes that are not UTF-8 with a message saying how to fix the file', () => {
		const bytes = cp1252('{"name":"', '"}');
		expect(() => decodeJsonFile(bytes)).toThrow(TextFileError);
		expect(() => decodeJsonFile(bytes)).toThrow('This file isn’t UTF-8 text, which a JSON or GeoJSON file must be. Save it again as UTF-8 and load that.');
	});
});

describe('decodeXmlFile: KML says its own encoding in its XML declaration', () => {
	it('reads UTF-8 with no declaration, a UTF-8 declaration or a BOM (positive control)', () => {
		expect(decodeXmlFile(enc('<kml><name>Rösch</name></kml>'))).toBe('<kml><name>Rösch</name></kml>');
		expect(decodeXmlFile(enc('<?xml version="1.0" encoding="UTF-8"?><kml>ö</kml>'))).toBe('<?xml version="1.0" encoding="UTF-8"?><kml>ö</kml>');
		expect(decodeXmlFile(Uint8Array.of(0xef, 0xbb, 0xbf, ...enc('<kml/>')))).toBe('<kml/>');
	});

	it('honours a declared Windows-1252 or ISO-8859-1 encoding', () => {
		for (const label of ['windows-1252', 'ISO-8859-1']) {
			const bytes = cp1252(`<?xml version='1.0' encoding='${label}'?>\n<kml><name>`, '</name></kml>');
			expect(new TextDecoder().decode(bytes)).toContain('�');
			expect(decodeXmlFile(bytes)).toBe(`<?xml version='1.0' encoding='${label}'?>\n<kml><name>Rösch m³/a</name></kml>`);
		}
	});

	it('reads UTF-16 by its BOM', () => {
		expect(decodeXmlFile(utf16le('<?xml version="1.0" encoding="UTF-16"?><kml>ö</kml>'))).toBe('<?xml version="1.0" encoding="UTF-16"?><kml>ö</kml>');
		expect(decodeXmlFile(utf16be('<kml>ö</kml>'))).toBe('<kml>ö</kml>');
	});

	it('refuses bytes that are not UTF-8 when the declaration names no other encoding, and an encoding it can’t read', () => {
		expect(() => decodeXmlFile(cp1252('<kml><name>', '</name></kml>'))).toThrow(
			'This file isn’t UTF-8 text and its <?xml?> line names no other encoding. Save it again as UTF-8 and load that.'
		);
		expect(() => decodeXmlFile(cp1252('<?xml version="1.0" encoding="UTF-8"?><kml>', '</kml>'))).toThrow(TextFileError);
		expect(() => decodeXmlFile(enc('<?xml version="1.0" encoding="x-made-up"?><kml/>'))).toThrow(
			'This file says its text is in “x-made-up”, which can’t be read here. Save it again as UTF-8 and load that.'
		);
	});
});
