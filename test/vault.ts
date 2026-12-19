import type { PluginContext } from "@windline/sdk";

type RecordValue = {
  id: string;
  name: string;
  value: string;
  provider: string;
  scope: { kind: "plugin"; plugin: string };
  version: number;
  createdAt: string;
  updatedAt: string;
};

export function vault() {
  const records = new Map<string, RecordValue>();
  const values = new Map<string, string>();
  const providers = ["vault"];
  let broken = false;

  function metadata(record: RecordValue) {
    const { value: _value, ...publicRecord } = record;
    return publicRecord;
  }
  function bySelector(input: { id?: string; name?: string; scope?: Record<string, string> }) {
    return [...records.values()].find((record) => {
      if (input.id && record.id !== input.id) return false;
      if (input.name && record.name !== input.name) return false;
      if (input.scope?.kind && record.scope.kind !== input.scope.kind) return false;
      if (input.scope?.plugin && record.scope.plugin !== input.scope.plugin) return false;
      return true;
    });
  }
  const scopes = {
    providers: () => providers,
    async call(scope: string, provider: string, method: string, input: Record<string, any> = {}) {
      if (scope !== "secret@1" || provider !== "vault" || !providers.includes(provider)) throw new Error("Wrong provider");
      if (method === "list") return [...records.values()].filter((record) => {
        if (input.scope?.kind && record.scope.kind !== input.scope.kind) return false;
        if (input.scope?.plugin && record.scope.plugin !== input.scope.plugin) return false;
        return true;
      }).map(metadata);
      if (method === "getMetadata") {
        const item = bySelector(input);
        return item ? metadata(item) : null;
      }
      if (method === "get") {
        const item = bySelector(input);
        if (!item) throw Object.assign(new Error("Missing"), { code: "SECRET_NOT_FOUND" });
        return { metadata: metadata(item), value: broken ? "truncated" : item.value };
      }
      if (method === "put" && input.ifNotExists) {
        const existing = bySelector({ name: input.name, scope: input.scope });
        if (existing) return metadata(existing);
        const now = new Date().toISOString();
        const record: RecordValue = {
          id: crypto.randomUUID(),
          name: input.name,
          value: input.value,
          provider,
          scope: input.scope ?? { kind: "plugin", plugin: "windline-mcp" },
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        records.set(record.id, record);
        values.set(record.id, record.value);
        return metadata(record);
      }
      if (method === "rotate") {
        const item = bySelector(input);
        if (!item) throw Object.assign(new Error("Missing"), { code: "SECRET_NOT_FOUND" });
        if (input.expectedVersion !== undefined && input.expectedVersion !== item.version)
          throw Object.assign(new Error("Conflict"), { code: "SECRET_CONFLICT" });
        item.value = input.newValue;
        item.version++;
        item.updatedAt = new Date().toISOString();
        values.set(item.id, item.value);
        return metadata(item);
      }
      if (method === "delete") {
        const item = bySelector(input);
        if (!item) return { deleted: false };
        records.delete(item.id);
        values.delete(item.id);
        return { deleted: true };
      }
      throw new Error("Unexpected secret operation.");
    },
  } as unknown as PluginContext["scopes"];

  return {
    values,
    records,
    providers,
    scopes,
    async put(name: string, value: string) {
      const result = (await scopes.call("secret@1", "vault", "put", {
        name,
        value,
        scope: { kind: "plugin", plugin: "windline-mcp" },
        ifNotExists: true,
      })) as { id: string };
      return { provider: "vault", id: result.id };
    },
    async rotate(ref: { provider: string; id: string }, value: string) {
      await scopes.call("secret@1", ref.provider, "rotate", { id: ref.id, newValue: value });
    },
    failVerification() {
      broken = true;
    },
  };
}
