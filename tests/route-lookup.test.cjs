const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "route_lookup.html"), "utf8");
const lookupCode = html.slice(html.indexOf("    const CITY_TO_ZIP"), html.indexOf("    function loadOverrides()"));
const overrideCode = html.slice(html.indexOf("    function loadOverrides()"), html.indexOf("    function ocrVariants(s)"));
const loadCode = html.slice(html.indexOf("    async function loadDefaultData()"), html.indexOf("    function saveData(d)"));
const ocrCode = html.slice(html.indexOf("    function scoreLine(line)"), html.indexOf("    let ocrWorker = null"));
const tables = Object.fromEntries(["94019", "94061"].map((zip) => [
  zip,
  JSON.parse(fs.readFileSync(path.join(root, "routes", `${zip}.json`), "utf8"))
]));

const lookup = vm.runInNewContext(`${lookupCode}\n({ parseBounds, parseQuery, lookupInZip, findNearbyRoutes })`);
const getOcrCandidates = vm.runInNewContext(`${ocrCode}\ngetOcrCandidates`);

function routesFor(address) {
  const query = lookup.parseQuery(address, "94019");
  return lookup.lookupInZip(tables[query.zip], query.houseNum, query.streetQuery)
    .map(({ entry }) => entry.route);
}

test("short ranges denote hundred blocks; full and mixed ranges are literal", () => {
  for (const [range, expected] of [
    ["00", [0, 99]], ["02", [200, 299]], ["06-09", [600, 999]],
    ["10-11", [1000, 1199]], ["00-02", [0, 299]],
    ["451-580", [451, 580]], ["582", [582, 582]], ["24-224 (B)", [24, 224]]
  ]) {
    assert.deepEqual(Array.from(lookup.parseBounds(range)), expected, range);
  }
  assert.equal(lookup.parseBounds("invalid"), null);
  assert.equal(lookup.parseBounds("11-10"), null);
});

test("lookup uses route table bounds and does not return out-of-range routes", () => {
  for (const [address, expected] of [
    ["580 AVE ALHAM 94019", ["R001"]],
    ["581 AVE ALHAM 94019", []],
    ["582 AVE ALHAM 94019", ["R777"]],
    ["600 ADAMS 94061", ["1"]],
    ["999 ADAMS 94061", ["1"]],
    ["1000 ADAMS 94061", ["27"]],
    ["1199 ADAMS 94061", ["27"]],
    ["1200 ADAMS 94061", []],
    ["99 ALVERNO 94061", ["24"]],
    ["100 ALVERNO 94061", []],
    ["24 CABRILLO (S) 94019", ["R002"]],
    ["224 CABRILLO (S) 94019", ["R002"]],
    ["225 CABRILLO (S) 94019", []],
    ["1300 ADDISON 94061", ["3"]],
    ["1399 ADDISON 94061", ["3"]],
    ["1400 ADDISON 94061", []]
  ]) {
    assert.deepEqual(Array.from(routesFor(address)), expected, address);
  }
});

test("nearby suggestions use the nearest ranges on both sides of the exact street", () => {
  const nearby = lookup.findNearbyRoutes(tables["94019"], 581, "AVE ALHAM");
  assert.deepEqual(Array.from(nearby, ({ entry, side, distance }) => [entry.route, side, distance]), [
    ["R001", "lower", 1], ["R777", "higher", 1]
  ]);
  assert.deepEqual(Array.from(lookup.findNearbyRoutes(tables["94019"], 581, "AVE ALH")), []);
  assert.deepEqual(Array.from(lookup.findNearbyRoutes(tables["94019"], null, "AVE ALHAM")), []);
  assert.deepEqual(Array.from(lookup.findNearbyRoutes(tables["94061"], 581, "AVE ALHAM")), []);
});

test("nearby suggestions preserve ties and ignore ranges without routes", () => {
  const data = { streets: { TEST: [
    { range: "100-199", route: "A" },
    { range: "100-199", route: "B" },
    { range: "201-299", route: null },
    { range: "300-399", route: "C" }
  ] } };
  const nearby = lookup.findNearbyRoutes(data, 200, "TEST");
  assert.deepEqual(Array.from(nearby, ({ entry, distance }) => [entry.route, distance]), [
    ["A", 1], ["B", 1], ["C", 100]
  ]);
});

test("manual decisions persist only for the selected address and can be changed or removed", () => {
  const values = new Map([["overrides", JSON.stringify({ "94019:AVE ALHAM": "old" })]]);
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value)
  };
  const createOverrides = () => vm.runInNewContext(
    `const OVERRIDES_KEY = "overrides"; ${lookupCode} ${overrideCode}
     ({ getOverride, saveOverride, removeOverride })`,
    { localStorage: storage }
  );
  const first = createOverrides();
  first.saveOverride("94019", 581, "AVE ALHAM", "R001");
  const second = createOverrides();
  assert.equal(second.getOverride("94019", 581, "AVENUE ALHAM"), "R001");
  assert.equal(second.getOverride("94019", 582, "AVE ALHAM"), null);
  assert.equal(second.getOverride("94061", 581, "AVE ALHAM"), null);
  assert.equal(second.getOverride("94019", 581, "AVE BALBOA"), null);
  second.saveOverride("94019", 581, "AVE ALHAM", "R777");
  assert.equal(first.getOverride("94019", 581, "AVE ALHAM"), "R777");
  second.removeOverride("94019", 581, "AVE ALHAM");
  assert.equal(first.getOverride("94019", 581, "AVE ALHAM"), null);
  assert.equal(JSON.parse(values.get("overrides"))["94019:AVE ALHAM"], "old");
});

test("manual decisions report invalid or unwritable storage", () => {
  const storage = {
    getItem: () => "{invalid",
    setItem: () => { throw new Error("storage full"); }
  };
  const overrides = vm.runInNewContext(
    `const OVERRIDES_KEY = "overrides"; ${lookupCode} ${overrideCode}
     ({ getOverride, saveOverride })`,
    { localStorage: storage }
  );
  assert.throws(() => overrides.getOverride("94019", 581, "AVE ALHAM"), /JSON/);
  storage.getItem = () => null;
  assert.throws(() => overrides.saveOverride("94019", 581, "AVE ALHAM", "R001"), /storage full/);
});

function createDecisionStore(initial = {}) {
  const values = new Map([["overrides", JSON.stringify(initial)]]);
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value)
  };
  const api = vm.runInNewContext(
    `const OVERRIDES_KEY = "overrides"; ${lookupCode} ${overrideCode}
     ({ getOverride, saveOverride, exportDecisions, importDecisions })`,
    { localStorage: storage }
  );
  return { api, values };
}

test("decision files round-trip and merge with imported conflicts winning", () => {
  const source = createDecisionStore({ "94019:OLD STREET": "legacy" });
  source.api.saveOverride("94019", 581, "AVE ALHAM", "R001");
  source.api.saveOverride("94061", 1000, "ADAMS", "27");
  const payload = JSON.parse(JSON.stringify(source.api.exportDecisions()));
  assert.deepEqual(payload, {
    type: "route-lookup-decisions",
    version: 1,
    decisions: [
      { zip: "94019", houseNumber: 581, street: "AVE ALHAM", route: "R001" },
      { zip: "94061", houseNumber: 1000, street: "ADAMS", route: "27" }
    ]
  });
  const target = createDecisionStore({ "94019:OLD STREET": "legacy" });
  target.api.saveOverride("94019", 581, "AVE ALHAM", "R777");
  target.api.saveOverride("94019", 600, "AVE ALHAM", "R002");
  assert.equal(target.api.importDecisions(payload), 2);
  assert.equal(target.api.getOverride("94019", 581, "AVE ALHAM"), "R001");
  assert.equal(target.api.getOverride("94019", 600, "AVE ALHAM"), "R002");
  assert.equal(target.api.getOverride("94061", 1000, "ADAMS"), "27");
  assert.equal(JSON.parse(target.values.get("overrides"))["94019:OLD STREET"], "legacy");
});

test("invalid or duplicate decision imports do not modify saved decisions", () => {
  const target = createDecisionStore();
  target.api.saveOverride("94019", 581, "AVE ALHAM", "R001");
  const before = target.values.get("overrides");
  const valid = { zip: "94019", houseNumber: 582, street: "AVE ALHAM", route: "R777" };
  const cases = [
    { type: "route-lookup-decisions", version: 2, decisions: [] },
    { type: "route-lookup-decisions", version: 1, decisions: [valid, { ...valid, zip: "invalid" }] },
    { type: "route-lookup-decisions", version: 1, decisions: [valid, { ...valid, street: "AVENUE ALHAM" }] },
    { type: "route-lookup-decisions", version: 1, decisions: [{ ...valid, houseNumber: -1 }] },
    { type: "route-lookup-decisions", version: 1, decisions: [{ ...valid, route: "" }] }
  ];
  for (const payload of cases) {
    assert.throws(() => target.api.importDecisions(payload));
    assert.equal(target.values.get("overrides"), before);
  }
});

function createLoader({ saved = null, fetch } = {}) {
  return vm.runInNewContext(
    `const DEFAULT_ZIPS = ["94019", "94061"];
     const DEFAULT_METADATA = { default_zip: "94019" };
     const STORAGE_KEY = "routes";
     ${loadCode}
     ({ loadData, loadDefaultData })`,
    { localStorage: { getItem: () => saved }, fetch }
  );
}

test("default loading fetches both complete JSON tables", async () => {
  const requested = [];
  const loader = createLoader({
    fetch: async (url) => {
      requested.push(url);
      const zip = url.match(/(\d{5})\.json$/)[1];
      return { ok: true, json: async () => tables[zip] };
    }
  });
  const data = await loader.loadData();
  assert.deepEqual(requested.sort(), ["./routes/94019.json", "./routes/94061.json"]);
  assert.equal(Object.keys(data.zips["94019"].streets).length, Object.keys(tables["94019"].streets).length);
  assert.ok(data.zips["94061"].streets.ADDISON);
});

test("saved imports are preserved and table loading errors are reported", async () => {
  const saved = JSON.stringify({ zips: { "12345": { streets: {} } } });
  const stored = createLoader({ saved, fetch: () => { throw new Error("unexpected fetch"); } });
  assert.ok((await stored.loadData()).zips["12345"]);

  const missing = createLoader({ fetch: async () => ({ ok: false, status: 404 }) });
  await assert.rejects(missing.loadData(), /Could not load ZIP .*HTTP 404/);
  const invalid = createLoader({ fetch: async () => ({ ok: true, json: async () => ({}) }) });
  await assert.rejects(invalid.loadData(), /Invalid route table/);
});

test("OCR prioritizes a street address and includes its following ZIP line", () => {
  const candidates = getOcrCandidates("JANE DOE\n1300 ADDISON\nREDWOOD CITY CA 94061\n");
  assert.equal(candidates[0], "1300 ADDISON, REDWOOD CITY CA 94061");
  const query = lookup.parseQuery(candidates[0], "94019");
  assert.equal(query.zip, "94061");
  assert.deepEqual(Array.from(lookup.lookupInZip(tables[query.zip], query.houseNum, query.streetQuery), ({ entry }) => entry.route), ["3"]);
});

test("OCR candidates preserve single-line addresses and handle no text", () => {
  assert.equal(getOcrCandidates("582 AVE ALHAM 94019\nHALF MOON BAY")[0], "582 AVE ALHAM 94019");
  assert.deepEqual(Array.from(getOcrCandidates(" \n ")), []);
});
