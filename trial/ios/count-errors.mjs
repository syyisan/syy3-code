// 型検査の出力を、コードと場所ごとに数える。
import * as fs from "node:fs";
const text = fs.readFileSync(process.argv[2], "utf8").replace(/\x1b\[[0-9;]*m/g, "");
const errors = [...text.matchAll(/^(.+?)[(:](\d+)[,:](\d+)\)?(?::| -) error (TS\d+): (.*)$/gm)];
const count = (values) =>
  Object.entries(Object.groupBy(values, (v) => v)).map(([k, v]) => [k, v.length]).toSorted((a, b) => b[1] - a[1]);
const area = (file) => (/packages\/[^/]+/.exec(file)?.[0] ?? "app");
console.log(`errors: ${errors.length}, files: ${new Set(errors.map((e) => e[1])).size}`);
console.log("by area:", JSON.stringify(count(errors.map((e) => area(e[1])))));
console.log("by code:", JSON.stringify(count(errors.map((e) => e[4]))));
if (errors.length === 0) console.log(text.slice(-1500));
