/**
 * 假的 Emby：引导和体检要用到的那几个接口，回的形状照 4.9.3 真机（2026-12-16 抓的）。
 * 文件系统是虚拟的：mounts 把它那边的目录接到本地的真目录上（strm 目录），或者给一棵假目录（网盘挂载）。
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

/** 假目录：名字 → 子目录；文件写 null */
export interface FakeDir {
  [name: string]: FakeDir | null;
}

export interface FakeEmbySession {
  Client: string;
  DeviceName: string;
  DeviceId: string;
  /** 多少毫秒以前动过；默认刚刚 */
  idleMs?: number;
  NowPlayingItem?: { Id: string; Name: string; SeriesName?: string; ParentIndexNumber?: number; IndexNumber?: number };
}

export class FakeEmby {
  readonly serverId = "fake-emby-server";
  readonly users = new Map([
    ["admin", { password: "admin-pass", admin: true }],
    ["kid", { password: "kid-pass", admin: false }],
  ]);
  /** 密钥 → 应用名 */
  readonly keys = new Map<string, string>();
  readonly mounts = new Map<string, string | FakeDir>();
  readonly libraries: Array<{ Name: string; CollectionType?: string; Locations: string[]; ItemId: string; LibraryOptions: Record<string, unknown> }> = [];
  readonly items: Array<{ Id: string; Name: string; Path: string; SeriesName?: string; ParentIndexNumber?: number; IndexNumber?: number }> = [];
  sessions: FakeEmbySession[] = [];
  /** 登录拿到的令牌，退出就没了 */
  readonly logins = new Set<string>();
  /** 收到过的请求：`GET /Sessions` */
  readonly calls: string[] = [];
  /** 回 500 的接口：`POST /Environment/ValidatePath` */
  readonly broken = new Set<string>();
  /** ready：平常的；fresh：全新的，它自己的设置向导还没走过；loading：进程刚起来，问什么都说在加载 */
  state: "ready" | "fresh" | "loading" = "ready";
  /** 服务器配置；ServerName 空着时公开信息里给的是容器 id */
  config: { ServerName?: string; EnableUPnP: boolean; [key: string]: unknown } = { ServerName: "假 Emby", EnableUPnP: true };
  private seq = 0;
  private server: http.Server | null = null;
  base = "";

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): Promise<void> {
    this.server?.closeAllConnections();
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  addKey(key = `key-${++this.seq}`, app = "别的应用"): string {
    this.keys.set(key, app);
    return key;
  }

  /** 它那边的一个目录里有什么；没有这个目录是 null */
  list(dir: string): Array<{ name: string; isDir: boolean }> | null {
    const at = dir.replace(/\/+$/, "") || "/";
    if (at === "/") return [...new Set([...this.mounts.keys()].map((m) => m.split("/")[1]!))].map((name) => ({ name, isDir: true }));
    for (const [point, target] of this.mounts) {
      if (at !== point && !at.startsWith(`${point}/`)) {
        // 挂载点的上级：看得到通往挂载点的那一段
        if (point.startsWith(`${at}/`)) return [{ name: point.slice(at.length + 1).split("/")[0]!, isDir: true }];
        continue;
      }
      const rest = at.slice(point.length).split("/").filter(Boolean);
      if (typeof target === "string") {
        const real = path.join(target, ...rest);
        if (!fs.statSync(real, { throwIfNoEntry: false })?.isDirectory()) return null;
        return fs.readdirSync(real, { withFileTypes: true }).map((e) => ({ name: e.name, isDir: e.isDirectory() }));
      }
      const node = rest.reduce<FakeDir | null | undefined>((d, name) => d?.[name], target);
      return node ? Object.entries(node).map(([name, child]) => ({ name, isDir: child !== null })) : null;
    }
    return null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake");
    const route = `${req.method} ${url.pathname}`;
    this.calls.push(route);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const send = (status: number, data?: unknown): void => {
      res.writeHead(status, { "content-type": typeof data === "string" ? "text/plain; charset=utf-8" : "application/json" });
      res.end(data === undefined ? undefined : typeof data === "string" ? data : JSON.stringify(data));
    };

    if (this.state === "loading") return send(503, "Emby Server is loading. Please try again shortly.");
    if (route === "GET /System/Info/Public") return send(200, { Id: this.serverId, ServerName: this.config.ServerName ?? "3f862eae5bfb", Version: "4.9.3.0" });
    // 向导的接口只在没走完时不用登录，走完就和别的一样了
    if (this.state === "fresh" && url.pathname.startsWith("/Startup/")) {
      if (this.broken.has(route)) return send(500, "Internal Server Error");
      switch (route) {
        case "GET /Startup/Configuration":
          return send(200, { UICulture: "en-us" });
        case "POST /Startup/Configuration":
          this.config = { ...this.config, UICulture: body.UICulture };
          return send(204);
        case "POST /Startup/User":
          this.users.clear();
          this.users.set(String(body.Name), { password: String(body.Password ?? ""), admin: true });
          return send(200, {});
        case "POST /Startup/RemoteAccess":
          this.config = { ...this.config, EnableRemoteAccess: body.EnableRemoteAccess, EnableUPnP: body.EnableAutomaticPortMapping === true };
          return send(204);
        case "POST /Startup/Complete":
          this.state = "ready";
          return send(204);
      }
    }
    if (route === "POST /Users/AuthenticateByName") {
      const user = this.users.get(String(body.Username));
      if (!user || user.password !== body.Pw) return send(401, "无效用户名或密码。请重试。");
      const token = `login-${++this.seq}`;
      this.logins.add(token);
      return send(200, { AccessToken: token, ServerId: this.serverId, User: { Id: "u1", Policy: { IsAdministrator: user.admin } } });
    }
    const token = String(req.headers["x-emby-token"] ?? url.searchParams.get("api_key") ?? "");
    if (!this.keys.has(token) && !this.logins.has(token)) return send(401, "Access token is invalid or expired.");
    if (this.broken.has(route)) return send(500, "Internal Server Error");

    switch (route) {
      case "GET /System/Info":
        return send(200, { Id: this.serverId, Version: "4.9.3.0" });
      case "GET /System/Configuration":
        return send(200, this.config);
      case "POST /System/Configuration":
        this.config = body as typeof this.config;
        return send(204);
      case "GET /Auth/Keys":
        return send(200, { Items: [...this.keys].map(([AccessToken, AppName]) => ({ AccessToken, AppName, IsActive: true })), TotalRecordCount: this.keys.size });
      case "POST /Auth/Keys":
        this.addKey(undefined, url.searchParams.get("App") ?? "");
        return send(204);
      case "POST /Sessions/Logout":
        this.logins.delete(token);
        return send(204);
      case "GET /Environment/Drives":
        return send(200, ["", "/proc", "/etc/hosts", ...this.mounts.keys()].map((p) => ({ Name: p, Path: p, Type: "Directory" })));
      case "GET /Environment/DirectoryContents": {
        const dir = url.searchParams.get("Path") ?? "";
        const entries = this.list(dir);
        if (!entries) return send(404, `找不到目录 “${dir}” 。`);
        return send(200, entries.map((e) => ({ Name: e.name, Path: `${dir}/${e.name}`, Type: e.isDir ? "Directory" : "File" })));
      }
      case "POST /Environment/ValidatePath":
        return this.list(String(body.Path)) ? send(204) : send(404, `找不到目录 “${String(body.Path)}” 。`);
      case "GET /Library/VirtualFolders":
        return send(200, this.libraries);
      case "GET /Libraries/AvailableOptions":
        return send(200, {
          TypeOptions: [],
          DefaultLibraryOptions: { EnableRealtimeMonitor: true, TypeOptions: [{ Type: "Movie", MetadataFetchers: ["TheMovieDb"], ImageFetchers: ["TheMovieDb", "Image Capture"] }] },
        });
      case "POST /Library/VirtualFolders": {
        const options = body.LibraryOptions as { PathInfos: Array<{ Path: string }> } & Record<string, unknown>;
        const missing = options.PathInfos.find((p) => !this.list(p.Path));
        if (missing) return send(400, `The specified path does not exist: ${missing.Path}.`);
        const type = url.searchParams.get("collectionType");
        // 重名的照建，真 Emby 就是这样
        this.libraries.push({ Name: url.searchParams.get("name") ?? "", ...(type ? { CollectionType: type } : {}), Locations: options.PathInfos.map((p) => p.Path), ItemId: `lib-${++this.seq}`, LibraryOptions: options });
        return send(204);
      }
      case "POST /Library/Refresh":
        return send(204);
      case "GET /Sessions":
        return send(200, [
          // 拿 API Key 发的请求也是一个会话，设备号就是 Emby 自己的
          { Client: "OpenStrm", DeviceName: "emby", DeviceId: this.serverId, ServerId: this.serverId, LastActivityDate: new Date().toISOString() },
          ...this.sessions.map(({ idleMs = 0, ...s }) => ({ ...s, ServerId: this.serverId, LastActivityDate: new Date(Date.now() - idleMs).toISOString() })),
        ]);
      case "GET /Items": {
        const ids = url.searchParams.get("Ids");
        const library = this.libraries.find((l) => l.ItemId === url.searchParams.get("ParentId"));
        const hit = this.items.filter((i) => (ids ? i.Id === ids : !!library && library.Locations.some((d) => i.Path.startsWith(`${d}/`))));
        return send(200, { Items: hit.slice(0, Number(url.searchParams.get("Limit") ?? 50)).map((i) => ({ ...i, ServerId: this.serverId })), TotalRecordCount: hit.length });
      }
      default:
        return send(404, `没做：${route}`);
    }
  }
}
