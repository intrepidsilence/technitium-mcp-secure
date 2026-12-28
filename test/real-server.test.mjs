// Every tool, called the way an MCP client does, against a real Technitium DNS Server.
// Start it with scripts/test-server.sh: the tests create, change and delete things on that server.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const url = process.env.TEST_TECHNITIUM_URL;
assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:/, "run scripts/test-server.sh; never a live server");

const zone = "check.example";
const called = new Set();
let client;

async function connect(env = {}) {
  const c = new Client({ name: "real-server-test", version: "1" });
  await c.connect(new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../dist/index.js", import.meta.url).pathname],
    env: {
      PATH: process.env.PATH, TECHNITIUM_URL: url, TECHNITIUM_ALLOW_HTTP: "true",
      TECHNITIUM_USER: "admin", TECHNITIUM_PASSWORD: "admin", ...env,
    },
    stderr: "ignore",
  }));
  return c;
}

async function raw(name, args = {}, c = client) {
  called.add(name);
  const r = await c.callTool({ name, arguments: args });
  return { failed: r.isError === true, body: JSON.parse(r.content[0].text) };
}
async function call(name, args) {
  const r = await raw(name, args);
  assert.ok(!r.failed, `${name}: ${JSON.stringify(r.body)}`);
  return r.body;
}
const records = async () => (await call("dns_list_records", { zone })).records;
const has = (list, type, value) => list.some((r) => r.type === type && r.value.replaceAll('"', "").endsWith(value));

// A fresh process each time: the rate limits (5 deletions a minute) are counted per process.
beforeEach(async () => { client = await connect(); });
afterEach(async () => { await client?.close(); });

test("health, statistics, update check and settings", async () => {
  const health = await call("dns_health_check");
  assert.match(health.version, /^\d+\./);
  console.log(`Technitium ${health.version}`);
  assert.ok((await call("dns_get_stats", { period: "LastHour" })).stats);
  assert.ok("updateAvailable" in (await call("dns_check_update")));
  await call("dns_set_settings", { logQueries: true, forwarders: "192.0.2.1", forwarderProtocol: "Tcp" });
  const s = await call("dns_get_settings");
  assert.deepEqual(s.forwarders, ["192.0.2.1"]);
  assert.equal(s.forwarderProtocol, "Tcp");
});

test("zones: create, options, disable, enable, export", async () => {
  await call("dns_create_zone", { zone });
  assert.ok((await call("dns_list_zones")).zones.some((z) => z.name === zone));
  await call("dns_disable_zone", { zone });
  assert.equal((await call("dns_zone_options", { zone })).disabled, true);
  await call("dns_enable_zone", { zone });
  assert.equal((await call("dns_zone_options", { zone })).disabled, false);
  await call("dns_set_zone_options", { zone, disabled: true });
  assert.equal((await call("dns_zone_options", { zone })).disabled, true);
  await call("dns_set_zone_options", { zone, disabled: false });
  assert.match((await call("dns_export_zone", { zone })).zoneFile, /SOA/);
});

const kinds = [
  ["A", "a", "192.0.2.10", "192.0.2.11"],
  ["AAAA", "a", "2001:db8::10", "2001:db8::11"],
  ["CNAME", "c", "a.check.example", "b.check.example"],
  ["MX", "m", "mail.check.example", "mail2.check.example"],
  ["NS", "n", "ns1.check.example", "ns2.check.example"],
  ["PTR", "p", "host.check.example", "host2.check.example"],
  ["TXT", "_dmarc", "v=DMARC1;  p=none", "v=DMARC1;  p=reject"],
  ["SRV", "_sip._tcp", "10 5 5060 sip.check.example", "20 5 5061 sip2.check.example"],
  ["CAA", "ca", "0 issue one.example", "0 issue two.example"],
];
for (const [type, label, value, newValue] of kinds) {
  test(`${type} record: add, change, delete`, async () => {
    const domain = `${label}.${zone}`;
    await call("dns_add_record", { zone, domain, type, value, ttl: 300, priority: 5 });
    const added = (await records()).filter((r) => has([r], type, value));
    assert.equal(added[0]?.name, domain, "added, under its full name");
    if (type === "MX") assert.equal(added[0].value, `5 ${value}`);
    await call("dns_update_record", { zone, domain, type, value, newValue });
    let now = await records();
    assert.ok(has(now, type, newValue), "changed");
    assert.ok(!now.some((r) => r.name === domain && has([r], type, value)), "old value gone");
    assert.ok((await raw("dns_delete_record", { zone, domain, type, value: newValue })).body.warning, "asks first");
    await call("dns_delete_record", { zone, domain, type, value: newValue, confirm: true });
    assert.ok(!has(await records(), type, newValue), "deleted");
  });
}

test("an answer from the server itself, and its cache", async () => {
  await call("dns_add_record", { zone, domain: `www.${zone}`, type: "A", value: "192.0.2.80" });
  const r = await call("dns_resolve", { domain: `www.${zone}` });
  assert.match(JSON.stringify(r), /192\.0\.2\.80/);
  await call("dns_list_cache");
  await call("dns_delete_cached", { domain: "nothing.example" });
  assert.ok((await raw("dns_flush_cache")).body.warning);
  await call("dns_flush_cache", { confirm: true });
});

for (const [kind, add, list, remove, flush] of [
  ["blocked", "dns_block_domain", "dns_list_blocked", "dns_remove_blocked", "dns_flush_blocked"],
  ["allowed", "dns_allow_domain", "dns_list_allowed", "dns_remove_allowed", "dns_flush_allowed"],
]) {
  test(`${kind} domains: add, list, remove, flush`, async () => {
    const domain = `${kind}.example`;
    const listed = async () => JSON.stringify(await call(list, { domain })).includes('"SOA"');
    await call(add, { domain });
    assert.ok(await listed(), "added");
    await call(remove, { domain });
    assert.ok(!(await listed()), "removed");
    await call(add, { domain });
    assert.ok((await raw(flush)).body.warning, "asks first");
    await call(flush, { confirm: true });
    assert.ok(!(await listed()), "flushed");
  });
}

test("blocking: pause and refresh the lists", async () => {
  await call("dns_temp_disable_blocking", { minutes: 1 });
  await call("dns_update_blocklists");
});

test("DNSSEC of an unsigned zone", async () => {
  assert.equal((await call("dns_dnssec_info", { zone })).dnssecStatus, "Unsigned");
  assert.ok((await raw("dns_get_ds", { zone })).body, "an unsigned zone has no DS records; the server says so");
});

// The app store is on the internet; the rest of the file does not need it.
test("apps: store, install, settings, query log, uninstall", async () => {
  await call("dns_set_settings", { forwarders: "1.1.1.1", forwarderProtocol: "Udp" });
  const name = "Query Logs (Sqlite)";
  assert.ok((await call("dns_list_app_store")).storeApps.some((a) => a.name === name));
  await call("dns_install_app", { name });
  assert.ok((await call("dns_list_apps")).apps.some((a) => a.name === name));
  assert.ok((await call("dns_get_app_config", { name })).config);
  await call("dns_resolve", { domain: `www.${zone}` });
  assert.ok(Array.isArray((await call("dns_query_logs", { entriesPerPage: 5 })).entries));
  assert.ok((await raw("dns_uninstall_app", { name })).body.warning, "asks first");
  await call("dns_uninstall_app", { name, confirm: true });
  assert.ok(!(await call("dns_list_apps")).apps.some((a) => a.name === name));
});

test("two MX records for one mail server need the priority", async () => {
  const r = { zone, domain: `mm.${zone}`, type: "MX", value: "mail.check.example" };
  await call("dns_add_record", { ...r, priority: 1 });
  await call("dns_add_record", { ...r, priority: 2 });
  const before = (await records()).length;
  assert.ok((await raw("dns_delete_record", { ...r, confirm: true })).failed, "does not guess");
  await call("dns_delete_record", { ...r, priority: 2, confirm: true });
  const now = await records();
  assert.equal(now.length, before - 1);
  assert.ok(now.some((x) => x.type === "MX" && x.value === "1 mail.check.example"));
});

test("a record's comment is not part of its value", async () => {
  const api = async (path, fields) => {
    const r = await fetch(`${process.env.TEST_TECHNITIUM_URL}/api/${path}`, { method: "POST", body: new URLSearchParams(fields) });
    const j = await r.json();
    assert.equal(j.status, "ok", j.errorMessage);
    return j;
  };
  const { token } = await api("user/login", { user: "admin", pass: "admin" });
  const comments = 'Cluster managed; do not "update"';
  const add = (fields) => api("zones/records/add", { token, zone, ttl: "300", comments, ...fields });
  await add({ domain: `noted.${zone}`, type: "NS", nameServer: `ns9.${zone}` });
  await add({ domain: `noted-a.${zone}`, type: "A", ipAddress: "192.0.2.9" });
  await add({ domain: `noted-t.${zone}`, type: "TXT", text: 'v=1; p="x"' });
  const value = async (name) => (await records()).find((r) => r.name === `${name}.${zone}`)?.value;
  assert.equal(await value("noted"), `ns9.${zone}`);
  assert.equal(await value("noted-a"), "192.0.2.9");
  assert.equal(await value("noted-t"), '"v=1; p=\\"x\\""');
  assert.match((await records()).find((r) => r.type === "SOA").value, /^\S+ hostadmin\.\S+ \d+ /);
});

test("the rate limit stops a run of deletions", async () => {
  const tries = [];
  for (let i = 0; i < 6; i++) tries.push(await raw("dns_flush_blocked"));
  assert.deepEqual(tries.map((t) => t.failed), [false, false, false, false, false, true]);
});

test("wrong input and a missing zone are errors, not crashes", async () => {
  assert.ok((await raw("dns_create_zone", { zone: "bad name!" })).failed);
  for (const value of ["2001:db8::zz", "1.2.3", "fe80::1%en0"]) {
    assert.ok((await raw("dns_add_record", { zone, domain: `x.${zone}`, type: "AAAA", value })).failed, value);
  }
  assert.ok((await raw("dns_zone_options", { zone: "missing.example" })).failed);
  assert.ok((await raw("dns_no_such_tool")).failed);
  called.delete("dns_no_such_tool");
});

test("read-only mode hides and refuses every tool that changes something", async () => {
  const c = await connect({ TECHNITIUM_READONLY: "true" });
  try {
    const { tools } = await c.listTools();
    assert.ok(tools.length > 10 && !tools.some((t) => t.name === "dns_create_zone"));
    assert.ok((await raw("dns_create_zone", { zone: "readonly.example" }, c)).failed);
  } finally { await c.close(); }
});

test("a zone is deleted only when confirmed", async () => {
  assert.ok((await raw("dns_delete_zone", { zone })).body.warning);
  assert.ok((await call("dns_list_zones")).zones.some((z) => z.name === zone));
  await call("dns_delete_zone", { zone, confirm: true });
  assert.ok(!(await call("dns_list_zones")).zones.some((z) => z.name === zone));
});

test("every tool was called", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).filter((n) => !called.has(n)), []);
});
