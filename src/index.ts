import type { PluginContext, PluginHttpRequest, PluginModule } from "@justflows/sdk";
import { packageManifest } from "./package-manifest.js";
import {
  API_NAMESPACE,
  MAX_DEPARTMENTS,
  PLUGIN_ID,
  buildWidgetConfig,
  localDateInZone,
  localHourInZone,
  parseDepartments,
  toBoolean,
  type RawSettings,
} from "./settings.js";
import { resolveStrings } from "./strings.js";
import {
  buildAdminSettings,
  coreSettingsSchema,
  coreSettingsWrite,
  validateAdminSettingsUpdate,
  type AdminDataPayload,
} from "./admin-api.js";
import {
  ensureCounters,
  incrementCounter,
  incrementDayCounter,
  incrementDepartmentCounter,
  incrementHourCounter,
  incrementPageCounter,
  isAnalyticsEvent,
  readCounters,
} from "./counters.js";

/** Every key the widget reads, so one config request fills them in a single pass. */
const SETTING_KEYS = [
  "enabled",
  "whatsappNumber",
  "welcomeMessage",
  "welcomeMessageOpen",
  "welcomeMessageClosed",
  "presetMessages",
  "buttonPosition",
  "buttonColor",
  "buttonSize",
  "businessHoursEnabled",
  "businessOpenTime",
  "businessCloseTime",
  "businessDays",
  "schedule",
  "holidays",
  "businessTimezone",
  "openLabel",
  "closedLabel",
  "closedExtra",
  "openColor",
  "closedColor",
  "departments",
  "catalogUrl",
  "leadFormEnabled",
  "leadInterests",
  "leadConsentText",
  "analyticsEnabled",
  "analyticsPages",
  "nudgeEnabled",
  "nudgeDelaySeconds",
  "nudgeText",
  "nudgeMode",
  "widgetLanguage",
  "pageRules",
  "agentName",
  "agentRole",
  "agentPhoto",
  "utmPropagation",
] as const;

async function readRawSettings(ctx: PluginContext): Promise<RawSettings> {
  const values = await Promise.all(SETTING_KEYS.map((key) => ctx.settings.get(key)));
  const raw: RawSettings = {};
  SETTING_KEYS.forEach((key, index) => {
    raw[key] = values[index];
  });
  return raw;
}

/** The site's zone unless the operator pinned the widget to another one. */
async function siteTimeZone(ctx: PluginContext): Promise<string> {
  try {
    return await ctx.i18n.timeZone();
  } catch {
    return "UTC";
  }
}

/** The site's default locale code, or `en` when the host cannot say. */
async function siteDefaultLocale(ctx: PluginContext): Promise<string> {
  try {
    return await ctx.i18n.defaultLocale();
  } catch {
    return "en";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `GET /api/brayne-whatsapp-connect/config` (also reachable through the
 * legacy `/ext/<plugin id>/config` alias).
 *
 * The widget asks for this on every page rather than having settings inlined,
 * because `html.head` is a synchronous filter and cannot await `ctx.settings`.
 * `no-store` keeps a saved setting visible on the very next page load.
 */
async function handleConfig(ctx: PluginContext, req: PluginHttpRequest) {
  const [raw, timezone] = await Promise.all([readRawSettings(ctx), siteTimeZone(ctx)]);
  const query = req.query && typeof req.query === "object" ? req.query : {};
  /** The page the widget sits on, for page rules; bounded before matching. */
  const page = typeof query["page"] === "string" ? query["page"].slice(0, 300) : "";
  /** `navigator.language`, only consulted when the operator picked "auto". */
  const browserLang = typeof query["lang"] === "string" ? query["lang"].slice(0, 32) : "";
  const pageLocale =
    typeof req.locale === "string" && req.locale.length > 0
      ? req.locale
      : await siteDefaultLocale(ctx);
  const explicit = typeof raw.widgetLanguage === "string" ? raw.widgetLanguage : "";
  const strings = resolveStrings(explicit, browserLang, pageLocale);
  const config = buildWidgetConfig(raw, timezone, new Date(), { page, strings });
  return {
    body: config,
    headers: { "Cache-Control": "no-store" },
    /** A statically exported page runs on another origin and reads this config. */
    cors: true,
  };
}

/**
 * `POST /api/brayne-whatsapp-connect/analytics`.
 *
 * `csrf: false` because the caller is an anonymous visitor on a public page
 * with no session token to present; the counters carry no credentials and no
 * personal data. In exchange the handler refuses any request whose `Origin`
 * is not this site (`trustedOrigin === false`) and the host rate-limits the
 * route, so a hostile page cannot drive someone else's counter.
 *
 * The event travels as a query parameter and the request carries no body, so
 * it stays a CORS "simple request": a body would be `application/json` and
 * force a preflight the plugin router does not answer on an exported page.
 */
async function handleAnalytics(ctx: PluginContext, req: PluginHttpRequest) {
  const fromBody =
    isRecord(req.body) && typeof req.body["event"] === "string" ? req.body["event"] : "";
  const fromQuery = typeof req.query["event"] === "string" ? req.query["event"] : "";
  const event = fromBody || fromQuery;
  if (!isAnalyticsEvent(event)) {
    return { status: 400, body: { error: "Unknown event" }, cors: true };
  }
  if (req.trustedOrigin === false) {
    return { status: 403, body: { error: "Cross-origin request refused" }, cors: true };
  }

  const raw = await readRawSettings(ctx);
  if (!toBoolean(raw.analyticsEnabled, true)) {
    return { status: 200, body: { recorded: false }, cors: true };
  }

  const timezone = await siteTimeZone(ctx);
  const now = new Date();
  const localDate = localDateInZone(now, timezone);
  const localHour = localHourInZone(now, timezone);
  const departments = parseDepartments(raw.departments);

  let departmentIndex: number | null = null;
  let count: number | null;
  if (event === "send") {
    /** A send may name the department chip the visitor chose (0-based index). */
    const deptRaw = typeof req.query["dept"] === "string" ? req.query["dept"] : "";
    const dept = deptRaw.length > 0 ? Number(deptRaw) : Number.NaN;
    if (Number.isInteger(dept) && dept >= 0 && dept < MAX_DEPARTMENTS) {
      departmentIndex = dept;
      count = await incrementDepartmentCounter(ctx, dept);
    } else {
      count = await incrementCounter(ctx, "send");
    }
  } else {
    count = await incrementCounter(ctx, event);
  }

  /** Trend-chart day buckets, for every event the overview charts. */
  if (event === "open" || event === "preset" || event === "send") {
    await incrementDayCounter(ctx, event, localDate);
  }
  /** Busiest-hours buckets. */
  if (event === "open") await incrementHourCounter(ctx, "open", localHour);
  if (event === "send") await incrementHourCounter(ctx, "send", localHour);
  /** Page breakdown: only when the operator opted in, and the path only. */
  if (event === "open" && toBoolean(raw.analyticsPages, false)) {
    const pageParam =
      typeof req.query["page"] === "string" ? req.query["page"].slice(0, 200) : "";
    if (pageParam.startsWith("/") && !/[\s?#]/.test(pageParam)) {
      await incrementPageCounter(ctx, pageParam, localDate);
    }
  }

  /** Stage 4.5: administrators may subscribe to these events as webhooks. */
  emitWidgetEvent(ctx, event, departmentIndex !== null ? departments[departmentIndex]?.name ?? "" : "");

  return { status: 200, body: { recorded: count !== null, count }, cors: true };
}

/** Event names administrators can subscribe to (the plugin's own namespace). */
const WIDGET_EVENT_NAMES = [
  `${PLUGIN_ID}.open`,
  `${PLUGIN_ID}.close`,
  `${PLUGIN_ID}.preset`,
  `${PLUGIN_ID}.send`,
  `${PLUGIN_ID}.lead`,
] as const;

/**
 * Fire-and-forget automation event. Never throws into the analytics path:
 * a webhook queue hiccup must not eat a counter or a visitor's send. The
 * payload is JSON-safe and carries no personal data — just the event and the
 * department chip the visitor chose, when there is one.
 */
function emitWidgetEvent(ctx: PluginContext, event: string, department: string): void {
  try {
    ctx.hooks
      .emit(`${PLUGIN_ID}.${event}`, { event, department })
      .catch(() => {
        /** Subscriber failures are the host's concern, not the widget's. */
      });
  } catch {
    /** Older hosts without `hooks.emit` simply skip automation events. */
  }
}

/**
 * `GET /api/brayne-whatsapp-connect/admin-data`.
 *
 * Everything the plugin's own admin screen needs in one request: the settings
 * form view (defaults applied), the resolved widget the overview card mirrors,
 * the aggregate counters, and the site time zone. Administrator-only: the
 * admin app iframe runs with the operator's session, but the route never
 * trusts the frame to be the only caller.
 */
async function handleAdminData(ctx: PluginContext, req: PluginHttpRequest) {
  const denied = requireAdministrator(req);
  if (denied) return denied;
  const [raw, timezone, counters, pageLocale] = await Promise.all([
    readRawSettings(ctx),
    siteTimeZone(ctx),
    readCounters(ctx),
    siteDefaultLocale(ctx),
  ]);
  const explicit = typeof raw.widgetLanguage === "string" ? raw.widgetLanguage : "";
  const payload: AdminDataPayload = {
    settings: buildAdminSettings(raw),
    widget: buildWidgetConfig(raw, timezone, new Date(), {
      strings: resolveStrings(explicit, "", pageLocale),
    }),
    counters,
    siteTimeZone: timezone,
    today: localDateInZone(new Date(), timezone),
  };
  return { body: payload, headers: { "Cache-Control": "no-store" } };
}

/**
 * `GET /api/brayne-whatsapp-connect/csv`.
 *
 * Every counter row as CSV, for the admin app's export button. Administrator
 * only, never cached, and built from the same read the admin screen shows.
 */
async function handleCsv(ctx: PluginContext, req: PluginHttpRequest) {
  const denied = requireAdministrator(req);
  if (denied) return denied;
  const counters = await readCounters(ctx);
  const lines = Object.keys(counters)
    .sort()
    .map((key) => `${key},${counters[key]}`);
  return {
    body: ["counter,count", ...lines].join("\n"),
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="whatsapp-connect-counters.csv"',
      "Cache-Control": "no-store",
    },
  };
}

/**
 * `PUT /api/brayne-whatsapp-connect/admin-settings`.
 *
 * The admin app's save button. The host enforces the session CSRF token on
 * every non-GET plugin route (the app reads the `jf_csrf` cookie itself and
 * sends it as `x-csrf-token`); this handler adds the role check and the value
 * rules from `validateAdminSettingsUpdate`. Only the keys the caller sent are
 * written, so a partial save is a real partial save, and the response is the
 * fresh `admin-data` payload so the screen re-renders from one source.
 */
async function handleAdminSettings(ctx: PluginContext, req: PluginHttpRequest) {
  const denied = requireAdministrator(req);
  if (denied) return denied;
  const checked = validateAdminSettingsUpdate(req.body);
  if (!checked.ok) {
    return { status: 400, body: { error: checked.message, field: checked.field } };
  }
  for (const [key, value] of Object.entries(checked.values)) {
    await ctx.settings.set(key, value);
  }
  /**
   * `revalidate` because a saved setting can change what public pages show
   * through the widget's config fetch; the host drops page caches once this
   * response is sent, exactly like the core plugin settings route.
   */
  const fresh = await handleAdminData(ctx, req);
  return { ...fresh, revalidate: true };
}

/** 403 response for anything an administrator did not ask for. */
function requireAdministrator(req: PluginHttpRequest) {
  if (req.session?.role === "administrator") return null;
  return {
    status: 403,
    body: { error: "Administrator access required" },
    headers: { "Cache-Control": "no-store" },
  };
}

const brayneWhatsAppConnect: PluginModule = {
  /** Read from justflows.json so the module and the package file stay one manifest. */
  manifest: packageManifest,

  async activate(ctx: PluginContext) {
    ctx.logger.info("Brayne WhatsApp Connect activating");

    /**
     * The platform's own `<plugin id>.enabled` site switch: stored as a flag
     * limit of 0 it hides this plugin's admin pages and reports the feature as
     * off. `whenUnset: "on"` keeps the widget available until an operator or a
     * plan deliberately turns it off.
     */
    ctx.quotas.register({
      key: `${PLUGIN_ID}.enabled`,
      scope: "site",
      label: "WhatsApp Connect widget",
      unit: "flag",
      whenUnset: "on",
    });

    ctx.http.get("config", (req) => handleConfig(ctx, req));
    ctx.http.post("analytics", (req) => handleAnalytics(ctx, req), {
      csrf: false,
      rateLimit: { limit: 120, windowMs: 60_000, key: "analytics" },
    });
    ctx.http.get("admin-data", (req) => handleAdminData(ctx, req));
    ctx.http.put("admin-settings", (req) => handleAdminSettings(ctx, req));
    ctx.http.get("csv", (req) => handleCsv(ctx, req));

    /**
     * Stage 4.5: append this plugin's event names to the list administrators
     * can subscribe to, so a widget open/send can trigger their webhooks.
     * Removed automatically on deactivate, like every registration.
     */
    ctx.hooks.filter("webhook.eventTypes", (types) => [...types, ...WIDGET_EVENT_NAMES]);

    /**
     * Plugins → Settings is generated from `settingsSchema`. Schedule, holidays,
     * departments, and page rules are structured values the plugin screen edits;
     * the generic form would only show them as raw JSON. A dropped key is
     * neither shown nor saved. The filter runs for every plugin, so leave the
     * others alone.
     */
    ctx.hooks.filter("plugin.settings.schema", (schema, context) => {
      if (context.pluginId !== PLUGIN_ID) return schema;
      return coreSettingsSchema(schema);
    });

    /**
     * The same value rules as `PUT admin-settings`. The host stores only the
     * keys this filter returns, and it has no 400 path here, so an invalid
     * save stores nothing.
     */
    ctx.hooks.filter("plugin.settings.write", (values, context) => {
      if (context.pluginId !== PLUGIN_ID) return values;
      return coreSettingsWrite(values);
    });

    await ensureCounters(ctx);

    ctx.logger.info("Brayne WhatsApp Connect activated");
  },

  async deactivate(ctx: PluginContext) {
    /**
     * Routes, the quota meter and the site switch are owned by the host and
     * dropped automatically. Stored counters stay put so deactivating and
     * reactivating does not erase the numbers; `deleteData` is what clears them.
     */
    ctx.logger.info("Brayne WhatsApp Connect deactivated");
  },

  async deleteData(ctx: PluginContext) {
    await ctx.data.clear();
    ctx.logger.info("Brayne WhatsApp Connect deleteData (analytics counters cleared)");
  },
};

export default brayneWhatsAppConnect;

