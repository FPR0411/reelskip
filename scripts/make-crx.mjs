// Pack a Chrome extension ZIP into a CRX3 file.
//
// Chrome only accepts a CRX whose signature matches the key that produced the
// extension id, so the private key is kept outside the repository (.tmp/crx-key.pem,
// git ignored). Reusing the same key across releases keeps the id stable for anyone
// who installed a previous build.
//
// Usage: node scripts/make-crx.mjs <extension.zip> <out.crx> <private-key.pem>
import { createHash, createPublicKey, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const [, , zipPath, outPath, keyPath] = process.argv;
if (!zipPath || !outPath || !keyPath) {
  throw new Error("Usage: node scripts/make-crx.mjs <extension.zip> <out.crx> <private-key.pem>");
}

const privateKey = await readFile(keyPath, "utf8");
const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" });
const crxId = createHash("sha256").update(spki).digest().subarray(0, 16);

// SignedData { bytes crx_id = 1; }
const signedHeaderData = Buffer.concat([Buffer.from([0x0a, crxId.length]), crxId]);

const archive = await readFile(zipPath);
const signaturePayload = Buffer.concat([
  Buffer.from("CRX3 SignedData\x00", "latin1"),
  u32(signedHeaderData.length),
  signedHeaderData,
  archive,
]);
const signature = sign("sha256", signaturePayload, privateKey);

// CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; bytes signed_header_data = 10000; }
const proof = Buffer.concat([bytesField(1, spki), bytesField(2, signature)]);
const header = Buffer.concat([
  Buffer.from([0x12, ...varint(proof.length)]),
  proof,
  Buffer.from([0x82, 0xf1, 0x04, ...varint(signedHeaderData.length)]),
  signedHeaderData,
]);

const crx = Buffer.concat([
  Buffer.from("Cr24", "latin1"),
  u32(3),
  u32(header.length),
  header,
  archive,
]);

await writeFile(outPath, crx);
console.log(
  JSON.stringify({
    crx: outPath,
    bytes: crx.length,
    crxId: crxId.toString("hex"),
    extensionId: [...crxId.toString("hex")]
      .map((character) => String.fromCharCode(97 + parseInt(character, 16)))
      .join(""),
    sha256: createHash("sha256").update(crx).digest("hex"),
  }),
);

function u32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

function varint(value) {
  const bytes = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return bytes;
}

function bytesField(field, value) {
  return Buffer.concat([Buffer.from([(field << 3) | 2, ...varint(value.length)]), value]);
}
