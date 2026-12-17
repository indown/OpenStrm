import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "./client.js";
import { settings } from "./schema.js";
import { DEFAULT_AUTH, buildDefaultAppSettings } from "./defaults.js";
import { hashPassword } from "../services/password.js";
import { KEY } from "./keys.js";
import { moduleLogger } from "../lib/logger.js";

const log = moduleLogger("seed");

const SEEDED_MARKER_KEY = KEY.seededMarker;

export async function seedIfEmpty(): Promise<void> {
  const marker = db
    .select()
    .from(settings)
    .where(eq(settings.key, SEEDED_MARKER_KEY))
    .all();
  if (marker.length > 0) {
    log.info("[seed] already seeded, skip");
    return;
  }

  // 新装的没有默认口令：第一个打开页面的人在引导里设（POST /api/auth/setup）。设之前放一个谁都不知道的随机口令，登录一定不成
  const passwordHash = await hashPassword(randomBytes(32).toString("base64url"));

  db.transaction((tx) => {
    const auth: Record<string, unknown> = {
      username: DEFAULT_AUTH.username,
      password: passwordHash,
      mustChangePassword: false,
      setupPending: true,
    };
    for (const [k, v] of Object.entries(auth)) {
      tx.insert(settings)
        .values({ key: `auth.${k}`, value: JSON.stringify(v) })
        .run();
    }
    for (const [k, v] of Object.entries(buildDefaultAppSettings())) {
      tx.insert(settings)
        .values({ key: `app.${k}`, value: JSON.stringify(v) })
        .run();
    }
    // 首次使用引导从这里开始。老库没有这个键，升级上来的不会看到引导
    tx.insert(settings)
      .values({ key: KEY.setupState, value: JSON.stringify({ guide: "open" }) })
      .run();
    tx.insert(settings)
      .values({ key: SEEDED_MARKER_KEY, value: JSON.stringify(Date.now()) })
      .run();
  });

  log.info("[seed] inserted defaults");
}
