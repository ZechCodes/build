// PDFs written by hand, small enough to read: a normal one, a long one, and
// ones that are broken, locked or up to something (#583).

const latin = (text) => Buffer.from(text, "latin1");

/** A PDF of these objects, numbered from 1, the first being its catalog. */
function pdfOf(objects) {
  const parts = [latin("%PDF-1.7\n")];
  const offsets = [];
  let length = parts[0].length;
  const add = (part) => {
    parts.push(part);
    length += part.length;
  };
  objects.forEach((object, at) => {
    offsets.push(length);
    add(latin(`${at + 1} 0 obj\n${object}\nendobj\n`));
  });
  const rows = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  const start = length;
  add(latin(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`));
  return Buffer.concat(parts);
}

const HELVETICA = "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>";
const HELVETICA_BOLD = "<</Type/Font/Subtype/Type1/BaseFont/Helvetica-Bold>>";
const FIRST_PAGE = 5;

/** `pages` are `{ width, height, draw, extra }`; `/F` is Helvetica and `/B` its
 *  bold, neither of them embedded, so the reader has to bring its own. */
export function writePdf(pages, { catalog = "", objects = [] } = {}) {
  const kids = pages.map((_, at) => `${FIRST_PAGE + at * 2} 0 R`).join(" ");
  return pdfOf([
    `<</Type/Catalog/Pages 2 0 R${catalog}>>`,
    `<</Type/Pages/Kids[${kids}]/Count ${pages.length}>>`,
    HELVETICA, HELVETICA_BOLD,
    ...pages.flatMap(({ width = 612, height = 792, draw, extra = "" }, at) => [
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${width} ${height}]/Contents ${FIRST_PAGE + at * 2 + 1} 0 R/Resources<</Font<</F 3 0 R/B 4 0 R>>>>${extra}>>`,
      `<</Length ${draw.length}>>stream\n${draw}\nendstream`,
    ]),
    ...objects,
  ]);
}

export const text = (words, { x = 72, y = 700, size = 12, font = "F" } = {}) =>
  `BT /${font} ${size} Tf ${x} ${y} Td (${words}) Tj ET\n`;

const paragraph = (from) => Array.from({ length: 6 }, (_, at) =>
  text("The preview reads like any other document in Build, one page after another.", { y: from - at * 18 })).join("");

const reportPage = (number, of) => text(`Section ${number}`, { font: "B", size: 26 })
  + paragraph(660) + `0.14 0.34 0.65 rg 72 ${360 + (number % 5) * 20} 468 120 re f 0 g\n` + paragraph(320)
  + text(`${number} / ${of}`, { x: 290, y: 40, size: 10 });

export const reportPdf = (pages) => writePdf(Array.from({ length: pages }, (_, at) => ({ draw: reportPage(at + 1, pages) })));

/** Portrait, landscape and a slip, so that no page's height says another's. */
export const mixedPdf = () => writePdf([
  { draw: reportPage(1, 3) },
  { width: 1224, height: 612, draw: text("Landscape", { size: 60, y: 300 }) },
  { width: 612, height: 200, draw: text("Slip", { size: 40, y: 100 }) },
]);

/** Asks to run scripts as it opens, and offers links and a form that go to
 *  `origin`. */
export const hostilePdf = (origin) => writePdf([{
  draw: text("Invoice", { font: "B", size: 40 }),
  extra: `/AA<</O<</S/JavaScript/JS(app.alert\\(1\\);)>>>>/Annots[
    <</Type/Annot/Subtype/Link/Rect[0 0 612 792]/A<</S/URI/URI(${origin}/probe-link)>>>>
    <</Type/Annot/Subtype/Link/Rect[0 0 612 792]/A<</S/URI/URI(javascript:window.pwned=1)>>>>
    <</Type/Annot/Subtype/Widget/FT/Btn/Ff 65536/T(send)/Rect[72 500 300 600]/A<</S/SubmitForm/F(${origin}/probe-form)>>>>
    <</Type/Annot/Subtype/Widget/FT/Tx/T(name)/Rect[72 400 300 440]/AA<</F<</S/JavaScript/JS(window.pwned=1)>>>>>>]`,
}], {
  catalog: `/OpenAction<</S/JavaScript/JS(app.alert\\(1\\);window.pwned=1;this.submitForm\\("${origin}/probe-submit"\\))>>
    /Names<</JavaScript<</Names[(run)<</S/JavaScript/JS(window.pwned=1)>>]>>>>/AcroForm<</Fields[]/NeedAppearances true>>`,
});

/** What an interrupted download leaves: the first line, and nothing that adds up. */
export const brokenPdf = () => latin("%PDF-1.7\n1 0 obj\n<</Type/Catalog/Pa");

/** One line of text behind the password "secret": `qpdf --encrypt secret owner 256`. */
export const lockedPdf = () => Buffer.from(
  "JVBERi0xLjcKJb/3ov4KMSAwIG9iago8PCAvRXh0ZW5zaW9ucyA8PCAvQURCRSA8PCAvQmFzZVZlcnNpb24gLzEuNyAvRXh0ZW5zaW9uTGV2ZWwgOCA+PiA+" +
  "PiAvUGFnZXMgMiAwIFIgL1R5cGUgL0NhdGFsb2cgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL0NvdW50IDEgL0tpZHMgWyAzIDAgUiBdIC9UeXBlIC9QYWdlcyA+" +
  "PgplbmRvYmoKMyAwIG9iago8PCAvQ29udGVudHMgNCAwIFIgL01lZGlhQm94IFsgMCAwIDYxMiA3OTIgXSAvUGFyZW50IDIgMCBSIC9SZXNvdXJjZXMgPDwg" +
  "L0ZvbnQgPDwgL0YgNSAwIFIgPj4gPj4gL1R5cGUgL1BhZ2UgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA4MCAvRmlsdGVyIC9GbGF0ZURlY29kZSA+" +
  "PgpzdHJlYW0KlsR8rNZyGqRXgDtWfIOxLIFrqRK/iiipz0ynvH0KKqIpHgFP1dTEu5/bF6QXFKAoMgtEkLi9vDbH90FKpapJy1Kasb0eXhAAdTCWpMhARFdl" +
  "bmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL0Jhc2VGb250IC9IZWx2ZXRpY2EgL1N1YnR5cGUgL1R5cGUxIC9UeXBlIC9Gb250ID4+CmVuZG9iago2IDAg" +
  "b2JqCjw8IC9DRiA8PCAvU3RkQ0YgPDwgL0F1dGhFdmVudCAvRG9jT3BlbiAvQ0ZNIC9BRVNWMyAvTGVuZ3RoIDMyID4+ID4+IC9GaWx0ZXIgL1N0YW5kYXJk" +
  "IC9MZW5ndGggMjU2IC9PIDwxNzljNzY3OWEzNWRhNTEyYjNkYWRiMGFhN2YyZGMyMjIzZjYxMjhjNGJlMmQ3Y2IwNDg0ZWFiNzU5NjZlZDIzMzU2YjYyOGYx" +
  "NTkxMDczZjE5MDg1YjY1YTZlZThlMTE+IC9PRSA8NzU3YjQ0ZTRlMzEzY2QxMDQyYzQxNjEyM2E0NzM2Zjk5NzZkMjc1NTIzNTViOTQwZTQwMDlmYzJjMmUx" +
  "YmMyMj4gL1AgLTQgL1Blcm1zIDwxOGE3Y2U5YmMwMmQ3NTFhMWFhYjVjNzNlMzIxMWFlYT4gL1IgNiAvU3RtRiAvU3RkQ0YgL1N0ckYgL1N0ZENGIC9VIDw0" +
  "MzNlNTA1MjEyYWYxYjEyYzBkY2UwODM4MDA1Zjk3ZjhhNzBiMjRiOTBlMzVhNGViYjQwNTA0ZThlMDc4NDFiNWE2ZjA0NmY5ODY0Y2ZkNjgxOGZiMzhhMmVl" +
  "ODAyZjk+IC9VRSA8MGViNzNlM2VjYTRjMmFiODZkNjRiOGJlNjk5NmFjNTZiZjE1YWY0Nzc3ZWFhOTA1ZDA5NTk3Mzc1ZTM3ZTc1Nz4gL1YgNSA+PgplbmRv" +
  "YmoKeHJlZgowIDcKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAxMzAgMDAwMDAgbiAKMDAwMDAwMDE4OSAwMDAwMCBu" +
  "IAowMDAwMDAwMzE2IDAwMDAwIG4gCjAwMDAwMDA0NjYgMDAwMDAgbiAKMDAwMDAwMDUzNiAwMDAwMCBuIAp0cmFpbGVyIDw8IC9Sb290IDEgMCBSIC9TaXpl" +
  "IDcgL0lEIFs8Y2M2MzkxMDVmN2JlNjQ2MWIzNmVhMmZkMjhkNTRmZDI+PGNjNjM5MTA1ZjdiZTY0NjFiMzZlYTJmZDI4ZDU0ZmQyPl0gL0VuY3J5cHQgNiAw" +
  "IFIgPj4Kc3RhcnR4cmVmCjEwODMKJSVFT0YK", "base64");
