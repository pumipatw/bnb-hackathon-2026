import { PullOracleConsumerClient } from "@atlas-oracle/pull-oracle-consumer-sdk";
import { keccak256, recoverAddress, hexToBytes, bytesToBigInt, bytesToHex } from "viem";

const feedIds = process.argv.slice(2).length ? process.argv.slice(2) : ["1005"];
const apiKey = process.env.ATLAS_API_KEY;
if (!apiKey) {
  console.error("ATLAS_API_KEY missing");
  process.exit(1);
}

const client = new PullOracleConsumerClient({ http: { apiKey }, validate: false });

const t0 = Date.now();
const { extraData } = await client.fetchPrices(feedIds);
const ms = Date.now() - t0;

const b = hexToBytes(extraData);
let q = b.length;

const marker = bytesToHex(b.slice(q - 2, q));
q -= 2;
const sig = b.slice(q - 65, q);
q -= 65;
const count = b[q - 1];
q -= 1;

const packages = [];
for (let i = 0; i < count; i++) {
  const pkg = b.slice(q - (i + 1) * 20, q - i * 20);
  packages.push({
    feedId: Number(bytesToBigInt(pkg.slice(0, 4))),
    price: Number(bytesToBigInt(pkg.slice(4, 14))) / 1e18,
    timestamp: Number(bytesToBigInt(pkg.slice(14, 20))),
  });
}
packages.reverse();

const signedPart = b.slice(q - count * 20, q + 1);
const digest = keccak256(signedPart);
const signer = await recoverAddress({ hash: digest, signature: bytesToHex(sig) });

const ATLAS_SIGNER = "0x59eD4701224fD9e2a85Ef2946c2ab828C1dDC600";
const now = Math.floor(Date.now() / 1000);

console.log("http fetch:", ms + "ms", "| extraData:", b.length, "bytes | packages:", count);
console.log("marker:", marker, marker === "0x7096" ? "(ok)" : "(BAD)");
console.log("signer:", signer, signer.toLowerCase() === ATLAS_SIGNER.toLowerCase() ? "(official Atlas signer)" : "(NOT Atlas)");
for (const p of packages) {
  console.log(
    `feed ${String(p.feedId).padEnd(6)} price $${p.price.toFixed(2).padStart(12)}  ts ${p.timestamp}  age ${now - p.timestamp}s`,
  );
}
console.log("digest:", digest);
console.log("extraData:", extraData.length > 200 ? extraData.slice(0, 120) + "…" : extraData);
