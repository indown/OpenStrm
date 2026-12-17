/** 引导和体检一打开要知道的：账号、任务、Emby 配了没有。只看自己的库和内存，不问网盘也不问 Emby */
import path from "node:path";
import type { SetupOverview } from "@openstrm/shared";
import { listAccounts } from "../../db/repositories/accounts.js";
import { readAppSettings } from "../../db/repositories/settings.js";
import { mappedEmbyPort, mappedPlayerPort, proxyPort } from "../../lib/ports.js";
import { DATA_DIR } from "../../paths.js";
import { accountHealth } from "../drive/account-health.js";
import { dataDirOnHost } from "./host-path.js";
import { listSetupTasks } from "./library.js";
import { readSetupState } from "./state.js";

export function setupOverview(): SetupOverview {
  const state = readSetupState();
  const emby = readAppSettings().emby;
  return {
    guide: state.guide,
    firstPlay: state.firstPlay ?? null,
    accounts: listAccounts().map((a) => {
      const health = accountHealth(a.name);
      return { name: a.name, accountType: a.accountType, url: "url" in a ? a.url : "", status: health.status, message: health.entries[0]?.message ?? "" };
    }),
    tasks: listSetupTasks(),
    emby: { url: emby?.url ?? "", hasKey: Boolean(emby?.apiKey?.trim()) },
    hostDir: dataDirOnHost(path.resolve(DATA_DIR)).host,
    playerPort: mappedPlayerPort() ?? proxyPort(),
    embyPort: mappedEmbyPort(),
  };
}
