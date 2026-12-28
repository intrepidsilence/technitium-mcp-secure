import { TechnitiumClient } from "../client.js";
import { ToolEntry } from "../types.js";
import { validateDomain, validateRecordType, validateIp } from "../validate.js";

/** Types whose value ends in a domain name, which a zone file may write relative to the zone. */
const NAME_VALUED = new Set(["CNAME", "NS", "PTR", "MX", "SRV"]);

/** Parse a BIND-format zone export into structured records with full names */
function parseBind(
  zone: string,
  bindText: string
): Array<{ name: string; ttl: number; type: string; value: string }> {
  const records: Array<{ name: string; ttl: number; type: string; value: string }> = [];
  // In a zone file only a name that ends in a dot is complete; "a.b" means "a.b.<zone>".
  const full = (name: string) =>
    name === "@" ? zone : name.endsWith(".") ? name.slice(0, -1) || "." : `${name}.${zone}`;

  for (const raw of bindText.split("\n")) {
    // Format: <name> <ttl> IN <type> <rdata...> [;comment]. The value keeps its inner spaces (TXT),
    // and a ";" inside quotes belongs to it.
    const m = /^(\S+)\s+(\d+)\s+IN\s+(\S+)\s+((?:"(?:\\.|[^"\\])*"|[^";])*)/.exec(raw);
    if (!m || m[1].startsWith(";") || m[1].startsWith("$")) continue;
    const [, name, ttl, type] = m;
    const rdata = m[4].trim();
    const value = NAME_VALUED.has(type)
      ? rdata.replace(/\S+$/, full)
      : type === "SOA"
        ? rdata.replace(/^(\S+)(\s+)(\S+)/, (_, ns, gap, mail) => full(ns) + gap + full(mail))
        : rdata;
    records.push({ name: full(name), ttl: parseInt(ttl, 10), type, value });
  }

  return records;
}

/** The API's field names for one record value; "new" ones for the update call. */
function valueParams(
  type: string,
  value: string,
  priority: unknown,
  isNew = false
): Record<string, string> {
  const fields: Record<string, string> = {};
  const set = (name: string, v: string) => {
    fields[isNew ? `new${name[0].toUpperCase()}${name.slice(1)}` : name] = v;
  };
  switch (type) {
    case "A":
    case "AAAA":
      set("ipAddress", validateIp(value));
      break;
    case "CNAME":
      // A name has one CNAME, so the update call takes the new value as plain "cname".
      fields.cname = validateDomain(value);
      break;
    case "NS":
      set("nameServer", validateDomain(value));
      break;
    case "PTR":
      set("ptrName", validateDomain(value));
      break;
    case "MX":
      set("exchange", validateDomain(value));
      if (priority !== undefined) set("preference", String(priority));
      break;
    case "TXT":
      set("text", value);
      break;
    case "SRV": {
      const m = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)$/.exec(value.trim());
      if (!m) throw new Error("SRV value must be: priority weight port target (e.g. '10 5 5060 sip.example.com')");
      set("priority", m[1]);
      set("weight", m[2]);
      set("port", m[3]);
      set("target", validateDomain(m[4].replace(/\.$/, "")));
      break;
    }
    case "CAA": {
      const m = /^(\d+)\s+(\w+)\s+"?([^"]*)"?$/.exec(value.trim());
      if (!m) throw new Error("CAA value must be: flags tag value (e.g. '0 issue letsencrypt.org')");
      set("flags", m[1]);
      set("tag", m[2]);
      set("value", m[3]);
      break;
    }
    default:
      throw new Error(`${type} records are not supported by this tool; use the Technitium web console.`);
  }
  return fields;
}

/** The API identifies an MX record by exchange and preference; look the preference up when it was not given. */
async function mxPriority(
  client: TechnitiumClient,
  zone: string,
  domain: string,
  exchange: string,
  given: unknown
): Promise<unknown> {
  if (given !== undefined) return given;
  const data = await client.callOrThrow("/api/zones/records/get", { zone, domain });
  const matches = (data.records as Array<{ type: string; rData: { exchange?: string; preference?: number } }>)
    .filter((r) => r.type === "MX" && r.rData.exchange?.toLowerCase() === validateDomain(exchange));
  if (matches.length === 0) throw new Error(`No MX record for '${domain}' points to '${exchange}'`);
  if (matches.length > 1) throw new Error(`Several MX records for '${domain}' point to '${exchange}'; pass priority`);
  return matches[0].rData.preference;
}

export function recordTools(client: TechnitiumClient): ToolEntry[] {
  return [
    {
      definition: {
        name: "dns_list_records",
        description:
          "List DNS records in a zone. Optionally filter by a specific domain name within the zone. " +
          "When no domain is specified, returns all records across all zones matching the zone name " +
          "(including subzones like app.example.com when zone=example.com). " +
          "When domain is specified, returns records for that exact domain only.",
        inputSchema: {
          type: "object",
          properties: {
            zone: {
              type: "string",
              description:
                "Zone domain name (e.g. example.com). Can be a parent domain to list all subzones.",
            },
            domain: {
              type: "string",
              description:
                "Optional specific domain to filter (e.g. www.example.com). Defaults to the zone name if omitted.",
            },
          },
          required: ["zone"],
        },
      },
      readonly: true,
      handler: async (args) => {
        const zone = validateDomain(args.zone as string);

        if (args.domain) {
          // Specific domain requested — query that domain directly
          const domain = validateDomain(args.domain as string);
          const data = await client.callOrThrow("/api/zones/records/get", {
            zone,
            domain,
          });
          return JSON.stringify(data, null, 2);
        }

        // No domain specified — find all zones that match or are subzones of the requested name
        const zoneList = await client.callOrThrow("/api/zones/list");
        const allZones = (
          zoneList.zones as Array<{ name: string; internal: boolean }>
        ).filter(
          (z) =>
            !z.internal &&
            (z.name === zone || z.name.endsWith("." + zone))
        );

        if (allZones.length === 0) {
          // No matching zones — fall back to direct query (will surface API error if zone missing)
          const data = await client.callOrThrow("/api/zones/records/get", {
            zone,
            domain: zone,
          });
          return JSON.stringify(data, null, 2);
        }

        if (allZones.length === 1 && allZones[0].name === zone) {
          // Exact single zone — export to get ALL records (apex + subdomains)
          const bindText = await client.callRawTextGet("/api/zones/export", {
            zone,
          });
          return JSON.stringify(
            { zone, records: parseBind(zone, bindText) },
            null,
            2
          );
        }

        // Multiple zones or parent-level query — export each and combine
        const results: unknown[] = [];
        for (const z of allZones) {
          try {
            const bindText = await client.callRawTextGet("/api/zones/export", {
              zone: z.name,
            });
            results.push({ zone: z.name, records: parseBind(z.name, bindText) });
          } catch (e) {
            results.push({ zone: z.name, error: String(e) });
          }
        }
        return JSON.stringify(
          { totalZones: results.length, zones: results },
          null,
          2
        );
      },
    },
    {
      definition: {
        name: "dns_add_record",
        description:
          "Add a DNS record to a zone. Creates the zone automatically if it doesn't exist for Primary type.",
        inputSchema: {
          type: "object",
          properties: {
            zone: {
              type: "string",
              description: "Zone domain name",
            },
            domain: {
              type: "string",
              description: "Full domain name for the record",
            },
            type: {
              type: "string",
              enum: [
                "A",
                "AAAA",
                "CNAME",
                "MX",
                "NS",
                "PTR",
                "SRV",
                "TXT",
                "CAA",
              ],
              description: "Record type",
            },
            value: {
              type: "string",
              description:
                "Record value (IP for A/AAAA, hostname for CNAME/MX/NS/PTR, text for TXT, 'priority weight port target' for SRV, 'flags tag value' for CAA)",
            },
            ttl: {
              type: "number",
              description: "TTL in seconds (default: 3600)",
            },
            overwrite: {
              type: "boolean",
              description:
                "Overwrite existing records of the same type (default: false)",
            },
            priority: {
              type: "number",
              description: "Priority for MX records (default: 10)",
            },
          },
          required: ["zone", "domain", "type", "value"],
        },
      },
      readonly: false,
      handler: async (args) => {
        const zone = validateDomain(args.zone as string);
        const domain = validateDomain(args.domain as string);
        const recType = validateRecordType(args.type as string);
        const value = args.value as string;

        const params: Record<string, string> = {
          zone,
          domain,
          type: recType,
          overwrite: args.overwrite ? "true" : "false",
        };

        if (args.ttl) params.ttl = String(args.ttl);

        Object.assign(params, valueParams(recType, value, args.priority ?? 10));

        const data = await client.callOrThrow(
          "/api/zones/records/add",
          params
        );
        return JSON.stringify(data, null, 2);
      },
    },
    {
      definition: {
        name: "dns_update_record",
        description: "Update an existing DNS record.",
        inputSchema: {
          type: "object",
          properties: {
            zone: { type: "string", description: "Zone domain name" },
            domain: { type: "string", description: "Current domain name" },
            type: {
              type: "string",
              enum: ["A", "AAAA", "CNAME", "MX", "NS", "PTR", "TXT", "SRV", "CAA"],
              description: "Record type",
            },
            value: { type: "string", description: "Current record value" },
            newValue: { type: "string", description: "New record value" },
            newDomain: {
              type: "string",
              description: "New domain name (to rename)",
            },
            ttl: { type: "number", description: "New TTL in seconds" },
            priority: {
              type: "number",
              description: "Current MX priority; only needed when several MX records share a mail server",
            },
            newPriority: { type: "number", description: "New MX priority" },
          },
          required: ["zone", "domain", "type", "value", "newValue"],
        },
      },
      readonly: false,
      handler: async (args) => {
        const zone = validateDomain(args.zone as string);
        const domain = validateDomain(args.domain as string);
        const recType = validateRecordType(args.type as string);

        const params: Record<string, string> = {
          zone,
          domain,
          type: recType,
        };

        if (args.newDomain)
          params.newDomain = validateDomain(args.newDomain as string);
        if (args.ttl) params.ttl = String(args.ttl);

        const value = args.value as string;
        const newValue = args.newValue as string;

        const priority =
          recType === "MX"
            ? await mxPriority(client, zone, domain, value, args.priority)
            : undefined;
        Object.assign(
          params,
          valueParams(recType, value, priority),
          valueParams(recType, newValue, args.newPriority ?? priority, true)
        );

        const data = await client.callOrThrow(
          "/api/zones/records/update",
          params
        );
        return JSON.stringify(data, null, 2);
      },
    },
    {
      definition: {
        name: "dns_delete_record",
        description:
          "Delete a specific DNS record from a zone. Requires confirm=true to execute.",
        inputSchema: {
          type: "object",
          properties: {
            zone: { type: "string", description: "Zone domain name" },
            domain: {
              type: "string",
              description: "Domain name of the record",
            },
            type: {
              type: "string",
              enum: [
                "A",
                "AAAA",
                "CNAME",
                "MX",
                "NS",
                "PTR",
                "TXT",
                "SRV",
                "CAA",
              ],
              description: "Record type",
            },
            value: {
              type: "string",
              description: "Record value to delete, written as for dns_add_record",
            },
            priority: {
              type: "number",
              description: "MX priority; only needed when several MX records share a mail server",
            },
            confirm: {
              type: "boolean",
              description:
                "Must be true to confirm deletion. Without this, returns a warning instead of deleting.",
            },
          },
          required: ["zone", "domain", "type", "value"],
        },
      },
      readonly: false,
      handler: async (args) => {
        const zone = validateDomain(args.zone as string);
        const domain = validateDomain(args.domain as string);
        const recType = validateRecordType(args.type as string);
        const value = args.value as string;

        if (args.confirm !== true) {
          return JSON.stringify(
            {
              warning: `This will delete the ${recType} record for '${domain}' (value: ${value}). Set confirm=true to proceed.`,
            },
            null,
            2
          );
        }

        const params: Record<string, string> = {
          zone,
          domain,
          type: recType,
        };

        const priority =
          recType === "MX"
            ? await mxPriority(client, zone, domain, value, args.priority)
            : undefined;
        Object.assign(params, valueParams(recType, value, priority));

        const data = await client.callOrThrow(
          "/api/zones/records/delete",
          params
        );
        return JSON.stringify(
          {
            success: true,
            deleted: `${recType} ${domain} -> ${value}`,
            ...data,
          },
          null,
          2
        );
      },
    },
  ];
}
