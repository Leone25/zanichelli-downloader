/* offline.js

Description:
	The reader stores each ebook page as encrypted .svgz files on disk.
	This code saves the files in clear (unencrypted) format.
	To turn the svgz files in pdf, use offline_to_pdf.js

Details:
	Firefox stores the downloaded files in its IndexedDB.

	IDB values are stored as "structured clone" (SC) binary blobs.
	See: https://html.spec.whatwg.org/multipage/structured-data.html#structured-clone
	https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm
	Inside each blob, the actual file content lives after the SCTAG_TYPED_ARRAY_OBJECT tag (0xFFFF001F, stored LE = bytes 1f 00 ff ff).
	The content is usually Snappy-compressed (text/SVG/CSS files) or raw binary (PNG files, which are already compressed).
	Large files whose SC data exceeds Firefox's inline threshold are stored externally in the .files/ sibling directory,
	compressed with Snappy framing (magic ff 06 00 00 73 4e 61 50 70 59).

Prerequisites:
	install better-sqlite3 and snappy:
		npm install better-sqlite3
		npm install snappy
	N.B. better-sqlite3@13.2.0 requires Node.js >= 22

Usage:
     	node offline.js
*/

import Os from "node:os";
import readline from "node:readline/promises";
import Database from "better-sqlite3";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { uncompressSync } from "snappy";
import { gzipSync } from "zlib";
import {
	createPrivateKey,
	privateDecrypt,
	createDecipheriv,
	constants as cryptoConstants,
} from "crypto";

// ── paths ─────────────────────────────────────────────────────────────────────

const OUTPUT = "./offline_books";

async function selectProfile() {
	let homedir = Os.homedir();
	console.log("Current user homedir='" + homedir + "'");

	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	while (true) {
		const answer = await rl.question(
			"G: grant permission to access '.mozilla/firefox/' in homedir\n" +
			"C: change folder\n" +
			"E: Exit\n"
		);
		const accessPermission = answer.trim()[0]?.toUpperCase() ?? null;
		if ('E' == accessPermission) process.exit(0);
		if ('C' == accessPermission) homedir = await rl.question("Please type new homedir: ");
		if ('G' == accessPermission) break;
	}

	const iniPath = join(homedir, '.mozilla/firefox/profiles.ini');
	const ini = readFileSync(iniPath, 'utf8');

	const profiles = [];
	for (const section of ini.split(/\r?\n\r?\n/)) {
		if (!section.startsWith('[Profile')) continue;
		const name = section.match(/^Name=(.+)$/m)?.[1];
		const profilePath = section.match(/^Path=(.+)$/m)?.[1];
		const isRelative = section.match(/^IsRelative=(\d)/m)?.[1] === '1';
		if (name && profilePath) {
			const fullPath = isRelative
				? join(homedir, '.mozilla/firefox', profilePath)
				: profilePath;
			const zanFolder = join(fullPath, 'storage', 'default', 'https+++webreader.zanichelli.it');
			if (existsSync(zanFolder)) {
				profiles.push({ name, path: fullPath });
			}
		}
	}

	if (profiles.length === 0) {
		console.log('No Zanichelli files found in any Firefox profile');
		process.exit(0);
	}

	let profileRoot;
	if (profiles.length === 1) {
		profileRoot = profiles[0];
	} else {
		console.log('Profiles found:');
		profiles.forEach((p, i) => console.log(`  ${i + 1}. ${p.name} — ${p.path}`));
		const profileNum = await rl.question("Choose which profile to use: ");
		profileRoot = profiles[parseInt(profileNum) - 1] ?? profiles[0];
		console.log("Working on profile '" + profileRoot.name + "'");
	}
	rl.close();
	return profileRoot.path;
}

//Firefox IDB key encoding: every byte in the stored key is incremented by 1 
// (i.e. "+1 Caesar cipher").
//Compound (array) keys have an 0x80 type-tag prefix, with parts separated by
//a null byte (also +1 encoded, so it appears as 0x01 on disk).
function decodeKeyBytes(raw) {
	return Buffer.from(raw).map((b) => Math.max(0, b - 1));
}

function decodeSimpleKey(raw) {
// Simple string key: drop the leading type byte, then -1 each char.
	return decodeKeyBytes(Buffer.from(raw).slice(1)).toString("latin1");
}

function decodeCompoundKey(raw) {
// Compound key: 0x80 prefix, parts separated by encoded-null (0x00 on disk).
	const buf = Buffer.from(raw).slice(1); // drop 0x80
	const parts = [];
	let start = 0;
	for (let i = 0; i <= buf.length; i++) {
		if (i === buf.length || buf[i] === 0x00) {
			parts.push(decodeKeyBytes(buf.slice(start, i)).toString("latin1"));
			start = i + 1;
		}
	}
	return parts;
}

//Structured clone (SC) content extraction: each IDB value is serialised as a Firefox
//(SC) blob wrapping an object { name: string, id: string, file: Uint8Array }.
//The entire SC blob is Snappy-compressed at the outer level.
//After decompression, the Uint8Array payload is located by finding the
//SCTAG_TYPED_ARRAY_OBJECT tag: 0xFFFF001F → stored LE as bytes [1f 00 ff ff].
//SC atoms are 8-byte aligned. The tag byte pattern appears at bytes +4..+7
//of the first atom (high 32 bits = tag, low 32 bits = Uint8Array view type).
//The immediately following 8-byte atom encodes the byte length as uint64 LE.
//Layout from the found tag position:
//	+0  … +3   SCTAG_TYPED_ARRAY_OBJECT tag  (1f 00 ff ff)
//	+4  … +11  byte length as uint64 LE  (high 32 bits = 0 for files < 4 GB)
//	+12 …      actual file content
const TYPED_ARRAY_TAG = Buffer.from([0x1f, 0x00, 0xff, 0xff]);

// Snappy framing magic (external .files blobs)
const SNAPPY_FRAMING_MAGIC = Buffer.from([
	0xff, 0x06, 0x00, 0x00, 0x73, 0x4e, 0x61, 0x50, 0x70, 0x59,
]);

//Strip the Structured clone (SC) wrapper from a decompressed SC blob.
//Uses indexOf (first occurrence) so a false match inside large binary content
//cannot corrupt the result — the SC header always precedes the content.
function stripSCWrapper(buf) {
	const tagPos = buf.indexOf(TYPED_ARRAY_TAG);
	if (tagPos < 0 || tagPos + 12 > buf.length) return buf;

	const byteLength = Number(buf.readBigUInt64LE(tagPos + 4));
	if (byteLength > 0 && tagPos + 12 + byteLength <= buf.length)
		return buf.slice(tagPos + 12, tagPos + 12 + byteLength);

	return buf.slice(tagPos + 12);
}

function extractFromInlineSC(blob) {
// Decompress the outer Snappy wrapper.
	let buf;
	try {
		buf = uncompressSync(blob, { asBuffer: true });
	} catch (_) {
		buf = blob;
	}

// Strip the SC wrapper using the embedded byte-length field.
	return stripSCWrapper(buf);
}

//Snappy framing format decoder: external .files blobs use the Snappy framing format (RFC-like):
//     	10-byte stream identifier chunk, then data chunks:
//     		[chunk_type:1][chunk_len:3 LE][optional checksum:4][data]
//     	chunk_type 0x00 = compressed data, 0x01 = uncompressed data.
//The decompressed result is a raw SC blob; call stripSCWrapper() on it.
function extractFromSnappyFraming(buf) {
	const chunks = [];
	let pos = 0;

// Skip stream identifier chunk (always first, type=0xFF, length=6).
	if (buf.slice(0, 10).equals(SNAPPY_FRAMING_MAGIC)) {
		pos = 10; // 1 byte type + 3 bytes length + 6 bytes "sNaPpY"
	}

	while (pos < buf.length) {
		if (pos + 4 > buf.length) break;
		const chunkType = buf[pos];
		const chunkLen = buf.readUIntLE(pos + 1, 3);
		pos += 4;
		if (pos + chunkLen > buf.length) break;

		const chunkData = buf.slice(pos, pos + chunkLen);
		pos += chunkLen;

		if (chunkType === 0x00) {
// Compressed: 4-byte masked CRC32, then Snappy data.
			chunks.push(uncompressSync(chunkData.slice(4)));
		} else if (chunkType === 0x01) {
// Uncompressed: 4-byte masked CRC32, then raw data.
			chunks.push(chunkData.slice(4));
		}
// Other chunk types (0x02-0x7f skippable, 0x80-0xfd non-data) are ignored.
	}

	return stripSCWrapper(Buffer.concat(chunks));
}

//AES resource decryption: svgz files are stored in IDB as Base64(AES-128-CBC(SVG_text)).
//The AES key is obtained by RSA-PKCS1v15-decrypting enc_resource.key
//with the RSA private key stored in the _confd metadata record.
//Key and IV are both the same 16-byte AES key value.
function decryptAesResourceKey(parsed) {
	try {
		const keyDer = Buffer.from(parsed.key, "base64");
		const privKey = createPrivateKey({ key: keyDer, format: "der", type: "pkcs8" });
		const encAes = Buffer.from(parsed["enc_resource.key"], "base64");
		return privateDecrypt(
			{ key: privKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
			encAes,
		);
	} catch (e) {
		return null;
	}
}

//Decrypt a Base64-encoded AES-128-CBC ciphertext.
//key must be a 16-byte Buffer; IV equals key (same value).
function aesDecryptResource(ciphertextBuf, aesKey) {
	const ciphertext = Buffer.from(ciphertextBuf.toString("ascii").trim(), "base64");
	const decipher = createDecipheriv("aes-128-cbc", aesKey, aesKey);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

//Metadata / encryption-key extraction: the _confd record stores { enc.key, enc_resource.key, key }
//as a JSON string encoded as a Uint8Array inside the SC blob.
//The JSON is recoverable by collecting printable ASCII bytes starting from the first '{'.
function extractConfdJson(blob) {
// The IDB blob is Snappy-compressed. Decompress first, then find the JSON.
	let buf = blob;
	try { buf = uncompressSync(blob); } catch (_) { /* not Snappy? use as-is */ }

// Search for '{"enc.' — specific enough to avoid false starts in binary data.
	const marker = Buffer.from('{"enc.');
	for (let pos = buf.indexOf(marker); pos >= 0; pos = buf.indexOf(marker, pos + 1)) {
		let json = "", depth = 0, inStr = false;
		for (let i = pos; i < buf.length; i++) {
			const c = buf[i];
			if (c < 0x20 || c > 0x7e) break; // stop at non-printable
			const ch = String.fromCharCode(c);
			json += ch;
			if (!inStr) {
				if      (ch === "{") depth++;
				else if (ch === "}") { depth--; if (depth === 0) break; }
				else if (ch === '"') inStr = true;
			} else {
				if (ch === '"') inStr = false;
			}
		}
		if (depth === 0) {
			try { return JSON.parse(json); } catch (_) {}
		}
	}

	return null;
}


async function main() {

	const profilePath = await selectProfile();

	const idbDir = join(profilePath, 'storage', 'default', 'https+++webreader.zanichelli.it', 'idb');
	const sqliteFile = readdirSync(idbDir).find(f => f.endsWith('.sqlite'));
	if (!sqliteFile) {
		console.error('No SQLite database found in IDB directory: ' + idbDir);
		process.exit(1);
	}
	const IDB_SQLITE = join(idbDir, sqliteFile);
	const IDB_FILES = join(idbDir, sqliteFile.replace('.sqlite', '.files'));

	mkdirSync(OUTPUT, { recursive: true });

	const db = new Database(IDB_SQLITE, { readonly: true });

//encryption keys are stored on disk; I guess this makes sense in an app that is
//supposed to work even offline
	console.log("Reading encryption keys from metadata store");

	const metaRows = db
		.prepare(`
SELECT od.key, od.data
FROM object_data od
JOIN object_store os ON od.object_store_id = os.id
WHERE os.name = 'metadata' AND typeof(od.data) = 'blob'
`
		)
		.all();
	const bookKeys = {};
	const aesResourceKeys = {};  // bookId → 16-byte AES key Buffer for resources
	for (const { key, data } of metaRows) {
		const keyStr = decodeSimpleKey(Buffer.from(key));
		if (!keyStr.endsWith("_confd"))
			continue;
		const parsed = extractConfdJson(Buffer.from(data));
		if (!parsed) {
			console.warn(`	Warning: could not parse keys for ${keyStr}`);
			continue;
		}
		const cloudBookId = keyStr.replace("_confd", "");
		bookKeys[cloudBookId] = parsed;
		const aesKey = decryptAesResourceKey(parsed);
		if (aesKey) {
			aesResourceKeys[cloudBookId] = aesKey;
			console.log(`	Book ${cloudBookId}: encryption keys extracted`);
		} else {
			console.log(`	Book ${cloudBookId}: keys extracted (no AES resource key)`);
		}
	}
	if(0== Object.keys(bookKeys).length){
		console.log(`Could not extract keys`);
		return
	}

	writeFileSync(join(OUTPUT, "keys.json"), JSON.stringify(bookKeys, null, 2));
	console.log(`	→ saved to ${OUTPUT}/keys.json\n`);

// Extract file stores
	for (const storeName of ["files_1", "files_2"]) {
		console.log(`Processing store: ${storeName}…`);

		const fileRows = db
			.prepare(
`
SELECT od.key, od.file_ids, od.data
FROM object_data od
JOIN object_store os ON od.object_store_id = os.id
WHERE os.name = ?
`
			)
			.all(storeName);
		let	ok = 0
		,	skipped = 0
		;

		for (const { key, file_ids, data } of fileRows) {
			const rawKey = Buffer.from(key);

// Compound key: [bookId_chapter, /OPS/path/to/file]
			if (rawKey[0] !== 0x80) {
				skipped++;
				continue;
			}
			const parts = decodeCompoundKey(rawKey);
			if (parts.length < 2) {
				skipped++;
				continue;
			}

			const [bookChapter, filePath] = parts;
// bookChapter is e.g. "nnnnnnnn_base" or "nnnnnnnn_chapter-01"
			const bookId = bookChapter.split("_")[0];

			const outPath = join(OUTPUT, bookId, filePath);
			mkdirSync(dirname(outPath), { recursive: true });

			let content;

			try {
				if (file_ids) {
// External file: Snappy-framed blob in .files/{n}
// extractFromSnappyFraming decompresses the framing chunks and strips the SC wrapper.
					const fileNum = String(file_ids).replace(/\./g, "");
					const extBuf = readFileSync(join(IDB_FILES, fileNum));
					content = extractFromSnappyFraming(extBuf);
				} else {
// Inline structured clone blob
					content = extractFromInlineSC(Buffer.from(data));
				}

				if (!content || content.length === 0) {
					skipped++;
					continue;
				}

// svgz files are stored as Base64(AES-128-CBC(SVG_text)).
// Detect by absence of gzip magic (1f 8b); decrypt and re-compress.
				if (
					filePath.endsWith(".svgz") &&
					!(content[0] === 0x1f && content[1] === 0x8b)
				) {
					const aesKey = aesResourceKeys[bookId];
					if (aesKey) {
						try {
							const plainSvg = aesDecryptResource(content, aesKey);
							content = gzipSync(plainSvg);
						} catch (e) {
							console.warn(`	Warning: svgz decrypt failed for ${filePath}: ${e.message}`);
						}
					}
				}

				writeFileSync(outPath, content);
				ok++;
			} catch (err) {
				console.warn(`	Warning: ${filePath}: ${err.message}`);
				skipped++;
			}
		}

		console.log(`	→ ${ok} files written, ${skipped} skipped\n`);
	}

	db.close();
	console.log("Done.");
}

main();
