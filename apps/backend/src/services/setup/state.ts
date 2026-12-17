/**
 * 首次使用引导的状态。只记推不出来的几样：走没走完、第一次播成是什么时候、哪几个媒体库自己去 Emby 里建，
 * strm 目录上次在 Emby 的哪里找到的（下次先看那里），还有哪些任务的 strm 没跟上新前缀。每一站接没接通都现查，不存「走到第几步」。
 *
 * 新装的建库时写好 guide: open（db/seed.ts）。老库没有这一行，不给看引导；体检照样能用，用过会写上 guide: none
 */
import type { SetupGuide, SetupPlay } from "@openstrm/shared";
import { KEY } from "../../db/keys.js";
import { readKv, writeKv } from "../../db/repositories/life.js";
import { readAppSettings } from "../../db/repositories/settings.js";
import { embyBaseOf, sameEmbyServer } from "../emby/api.js";

/** 跟着某一台 Emby 的 */
export interface EmbyMemory {
  /** 本地目录在它那边的路径。键是任务 id，空串是整个数据目录 */
  dirs: Record<string, string>;
  /** 媒体库自己去它那边建的任务。只记说过的那几个：后来加的目录还要问 */
  ownLibraries: string[];
}

export interface SetupState {
  guide: SetupGuide;
  firstPlay?: SetupPlay;
  /** url 是哪一台的。能换 Emby 的地方有好几处（引导、设置页、智能体），不在换的时候清，用的时候比 */
  emby?: EmbyMemory & { url: string };
  /** 换了 strm 前缀、写出来的还没跟着改的任务。值是上次没改成的原因，空串是等着改（正在同步，或者刚换） */
  rewrites?: Record<string, string>;
}

export function readSetupState(): SetupState {
  return readKv<SetupState>(KEY.setupState) ?? { guide: "none" };
}

export function patchSetupState(patch: Partial<SetupState>): SetupState {
  const next = { ...readSetupState(), ...patch };
  writeKv(KEY.setupState, next);
  return next;
}

/** 现在连着的这台 Emby 上记下的；换过一台的从头来 */
export function embyMemory(): EmbyMemory {
  const { emby } = readSetupState();
  return emby && sameEmbyServer(emby.url, readAppSettings().emby?.url) ? emby : { dirs: {}, ownLibraries: [] };
}

export function rememberEmby(patch: Partial<EmbyMemory>): void {
  patchSetupState({ emby: { ...embyMemory(), ...patch, url: embyBaseOf(readAppSettings().emby?.url) } });
}
