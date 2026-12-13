/**
offline_to_pdf.js

Description:
	Converts an extracted offline ebook (from offline.js) to a PDF file.
	Reads content.opf for spine order, decompresses svgz pages, renders them
	via svg-to-pdfkit (same as what kitaboo does).
	The folder where to read raw data from is hardcoded: it is the same used by offline.js.

Usage:
	node offline_to_pdf.js [bookId]
*/

import fs from "fs";
import path from "path";
import { finished } from "stream/promises";
import { parseStringPromise as parseString } from "xml2js";
import { gunzipSync } from "zlib";
import PDFDocument from "pdfkit";
import SVGtoPDF from "svg-to-pdfkit";

PDFDocument.prototype.addSVG = function (svg, x, y, options) {
	return SVGtoPDF(this, svg, x, y, options), this;
};

const OUTPUT_DIR = "./offline_books";

function listBooks() {
	const entries = fs.readdirSync(OUTPUT_DIR, { withFileTypes: true })
		.filter(d => d.isDirectory())
		.map(d => d.name);
	if (entries.length === 0) {
		console.log("No books found in", OUTPUT_DIR);
		console.log("Run  node offline.js  first.");
	} else {
		console.log("Available books:");
		for (const id of entries) {
			const opf = path.join(OUTPUT_DIR, id, "OPS", "content.opf");
			let title = id;
			try {
				const xml = fs.readFileSync(opf, "utf8");
				const m = xml.match(/<dc:title>([^<]+)<\/dc:title>/);
				if (m) title = m[1];
			} catch (_) {}
			console.log(`${id}: ${title}`);
		}
		console.log("\nUsage:  node offline_to_pdf.js <bookId>");
	}
}

async function convertBook(bookId) {
	const opsDir = path.join(OUTPUT_DIR, bookId, "OPS");
	const opfPath = path.join(opsDir, "content.opf");

	if (!fs.existsSync(opfPath)) {
		console.error(`content.opf not found at ${opfPath}`);
		process.exit(1);
	}

	console.log("Parsing content.opf…");
	const content = await parseString(fs.readFileSync(opfPath, "utf8"));

	if (content.Error) throw new Error([...content.Error.Code, ...content.Error.Message].join(" "));

	const title = content.package.metadata[0]["dc:title"][0];
	console.log(`Title: ${title}`);

// Build manifest id to href map (images only)
	const items = {};
	for (const item of content.package.manifest[0].item) {
		const mt = item.$["media-type"];
		if (["image/svg+xml", "image/png", "image/jpeg"].includes(mt)) {
			items[item.$.id] = item.$.href;
		}
	}

	const spine = content.package.spine[0].itemref;
	console.log(`Pages in spine: ${spine.length}`);

// Detect page dimensions from the first svgz page
	let pageWidth = 595;
	let pageHeight = 842;
	const firstSpineId = spine[0].$.idref;
	const firstHref = items[`images${firstSpineId}svgz`] || items[`images${firstSpineId}png`];
	if (firstHref && firstHref.endsWith(".svgz")) {
		try {
			const svgText = gunzipSync(fs.readFileSync(path.join(opsDir, firstHref))).toString("utf8");
			const m = svgText.match(/viewBox="[^"]*\s(\d+(?:\.\d+)?)\s(\d+(?:\.\d+)?)"/);
			if (m) {
				pageWidth = parseFloat(m[1]);
				pageHeight = parseFloat(m[2]);
			}
		} catch (_) {}
	}
	console.log(`Page size: ${pageWidth} × ${pageHeight} pt`);

	const outFile = title.replace(/[^a-z0-9.\-]/gi, "_") + ".pdf";
	console.log(`Output: ${outFile}`);

	const doc = new PDFDocument({ size: [pageWidth, pageHeight], autoFirstPage: false });
	const output = fs.createWriteStream(outFile);
	doc.pipe(output);

	let ok = 0, skipped = 0;

	for (const [i, itemref] of spine.entries()) {
		const idref = itemref.$.idref;
		process.stdout.write(`\r  Page ${i + 1}/${spine.length}  (${idref})   `);

		const svgHref = items[`images${idref}svgz`];
		const pngHref = items[`images${idref}png`];
		const jpgHref = items[`images${idref}jpg`] || items[`images${idref}jpeg`];

		doc.addPage({ size: [pageWidth, pageHeight] });

		try {
			if (svgHref) {
				const svgBuf = fs.readFileSync(path.join(opsDir, svgHref));
				// svgz → gunzip → SVG text
				const svgText = gunzipSync(svgBuf).toString("utf8");
				doc.addSVG(svgText, 0, 0, { preserveAspectRatio: "xMinYMin meet" });
				ok++;
			} else if (pngHref) {
				const img = fs.readFileSync(path.join(opsDir, pngHref));
				doc.image(img, 0, 0, { fit: [pageWidth, pageHeight], align: "center", valign: "center" });
				ok++;
			} else if (jpgHref) {
				const img = fs.readFileSync(path.join(opsDir, jpgHref));
				doc.image(img, 0, 0, { fit: [pageWidth, pageHeight], align: "center", valign: "center" });
				ok++;
			} else {
				console.log(`\n  Skipped ${idref}: no image found in manifest`);
				skipped++;
			}
		} catch (err) {
			console.log(`\n  Error on ${idref}: ${err.message}`);
			skipped++;
		}
	}

	process.stdout.write("\n");
	doc.end();
	await finished(output);

	console.log(`\nDone: ${ok} pages written, ${skipped} skipped`);
	console.log(`PDF saved to: ${outFile}`);
}


const bookId = process.argv[2];

if (!bookId) {
	listBooks();
} else {
	convertBook(bookId).catch(err => {
		console.error("Error:", err.message);
		process.exit(1);
	});
}
