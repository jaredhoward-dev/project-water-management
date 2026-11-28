// The text of a file someone picked, decoded once, the same way everywhere
// (docs/ui.md § Text files people load). File.text() reads UTF-8 only, so a
// file Excel or another Windows tool saved in its code page turned every
// “ö”, “ê” or “³” into U+FFFD: “Rösch” was stored as “R�sch”.
//
// Three rules, by format:
// - Table text (CSV, TSV, a pasted-table file, DRM .rul/.tab): UTF-8 when it
//   is, UTF-16 by its BOM, else Windows-1252, the code page Excel's “CSV
//   (Comma delimited)” saves in on a Windows machine set to English or
//   Afrikaans. These files carry no encoding label, so this is a guess, but
//   the one that is right for the files people here actually have.
// - JSON and GeoJSON: UTF-8 (RFC 8259 § 8.1; RFC 7946 for GeoJSON), or
//   UTF-16 by its BOM. Every program that writes them (the app's own
//   export, QGIS, ogr2ogr, geojson.io) writes UTF-8, so other bytes mean a
//   hand edit in a legacy editor: refused with a message, never guessed, as
//   a wrong guess would store mangled names silently.
// - XML (KML): its BOM, else the encoding its <?xml?> declaration names,
//   else UTF-8, as the XML spec (§ 4.3.3, Appendix F) says. A file that
//   breaks its declared (or default) encoding is refused.

/** A picked file whose bytes can't be read as text; the message says how to fix it. */
export class TextFileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TextFileError';
	}
}

const SAVE_AS_UTF8 = 'Save it again as UTF-8 and load that.';

/** UTF-16 by its BOM (the decoder drops the BOM), else null. */
function utf16ByBom(bytes: Uint8Array): string | null {
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
	if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
	return null;
}

/** Strict UTF-8 (a BOM dropped), or null when the bytes aren't UTF-8. */
function utf8OrNull(bytes: Uint8Array): string | null {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

/** Whether these bytes are UTF-8 (pure ASCII included). */
export const isUtf8 = (bytes: Uint8Array) => utf8OrNull(bytes) !== null;

/** A table file's text (CSV, TSV, a .txt of rows, DRM .rul/.tab): UTF-8, UTF-16 by its BOM, else Windows-1252. */
export function decodeTextFile(bytes: Uint8Array): string {
	return utf16ByBom(bytes) ?? utf8OrNull(bytes) ?? new TextDecoder('windows-1252').decode(bytes);
}

/** A JSON or GeoJSON file's text: UTF-8, or UTF-16 by its BOM. Throws TextFileError otherwise. */
export function decodeJsonFile(bytes: Uint8Array): string {
	const text = utf16ByBom(bytes) ?? utf8OrNull(bytes);
	if (text === null) throw new TextFileError(`This file isn’t UTF-8 text, which a JSON or GeoJSON file must be. ${SAVE_AS_UTF8}`);
	return text;
}

// The declaration is ASCII in every encoding this reads without a BOM, so its first bytes as Latin-1 find it.
const DECLARATION = /^<\?xml\s[^>]*?\bencoding\s*=\s*(["'])([A-Za-z][A-Za-z0-9._-]*)\1/;

/** An XML file's text (KML): its BOM, else the encoding its <?xml?> line declares, else UTF-8. Throws TextFileError. */
export function decodeXmlFile(bytes: Uint8Array): string {
	const byBom = utf16ByBom(bytes);
	if (byBom !== null) return byBom;
	const utf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
	const label = utf8Bom ? null : DECLARATION.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 256)))?.[2];
	// A declared UTF-16 the BOM check didn't see was read as single bytes above, so the file isn't UTF-16: read it as UTF-8.
	if (!label || /^utf-?(8|16)/i.test(label)) {
		const text = utf8OrNull(bytes);
		if (text === null) {
			throw new TextFileError(
				label ? `This file says its text is UTF-8, but it isn’t. ${SAVE_AS_UTF8}` : `This file isn’t UTF-8 text and its <?xml?> line names no other encoding. ${SAVE_AS_UTF8}`
			);
		}
		return text;
	}
	let decoder: TextDecoder;
	try {
		decoder = new TextDecoder(label, { fatal: true });
	} catch {
		throw new TextFileError(`This file says its text is in “${label}”, which can’t be read here. ${SAVE_AS_UTF8}`);
	}
	try {
		return decoder.decode(bytes);
	} catch {
		throw new TextFileError(`This file says its text is in “${label}”, but it isn’t. ${SAVE_AS_UTF8}`);
	}
}
