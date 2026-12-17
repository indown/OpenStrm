"use client";

import { useEffect, useState } from "react";
import type { SetupOverview } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SecretInput } from "@/components/ui/secret-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { QRCODE_APPS, useQrcode115 } from "@/hooks/use-qrcode-115";
import { api, type DriveKind } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { accountLabel, DRIVE_FULL_LABEL } from "@/lib/drive";
import { newAccountName } from "@/lib/setup";
import { Note, Problem, Say, Segments, TextButton, Working } from "./bits";

type Account = SetupOverview["accounts"][number];

const KINDS = (["115", "quark", "openlist", "cd2"] as const).map((value) => ({ value, label: DRIVE_FULL_LABEL[value] }));
const STATUS: Record<Account["status"], string> = { ok: "登录有效", unknown: "已经连上", auth: "登录失效了", blocked: "被网盘限制访问了，过一阵再试" };

/** 网盘：没有账号时直接给登录的地方；已经有的列出来，失效的就地重新登录 */
export function DrivePanel({ accounts, onChanged }: { accounts: Account[]; onChanged: () => Promise<unknown> }) {
  const expired = accounts.find((a) => a.status === "auth");
  /** 给谁登录：null 是看列表，空串是新加一个 */
  const [target, setTarget] = useState<string | null>(expired ? expired.name : accounts.length === 0 ? "" : null);
  const [kind, setKind] = useState<DriveKind>("115");
  /** 存进去了、还没验过的新账号：断了网、网盘一时没回应。登录已经拿到手了，再试时接着验它，不用重新登录 */
  const [unverified, setUnverified] = useState("");
  /** 正在存、正在验。这时不让换网盘类型：刚存进去的那个会被当成另一种网盘的接着改 */
  const [busy, setBusy] = useState(false);
  const again = target ? accounts.find((a) => a.name === target) : undefined;
  /** 换一种网盘、不加了：没验过的别留着，不然看着像已经连上的 */
  const abandon = () => {
    if (unverified) void api.accounts.remove(unverified).catch(() => {});
    setUnverified("");
  };

  if (target === null) {
    return (
      <>
        <ul className="divide-y rounded-lg border">
          {accounts.map((a) => (
            <li key={a.name} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3.5 py-2.5 text-sm">
              <span className="font-medium">{accountLabel(a.name, a.accountType)}</span>
              <span className={a.status === "auth" || a.status === "blocked" ? "text-destructive" : "text-muted-foreground"}>{STATUS[a.status]}</span>
              <TextButton className="ml-auto" onClick={() => setTarget(a.name)}>
                重新登录
              </TextButton>
            </li>
          ))}
        </ul>
        <TextButton className="text-sm" onClick={() => setTarget("")}>
          再加一个网盘
        </TextButton>
      </>
    );
  }

  const shown = again?.accountType ?? kind;
  return (
    <>
      {again ? (
        <Say title={`重新登录 ${accountLabel(again.name, again.accountType)}`}>{again.status === "auth" && again.message && <Note>{again.message}</Note>}</Say>
      ) : (
        <Segments
          name="drive-kind"
          label="网盘类型"
          value={kind}
          options={KINDS}
          disabled={busy}
          onChange={(next) => {
            abandon();
            setKind(next);
          }}
        />
      )}
      <Login
        key={`${target}:${shown}`}
        kind={shown}
        relogin={again?.name}
        busy={busy}
        onBusy={setBusy}
        unverified={unverified}
        onUnverified={setUnverified}
        onDone={async () => {
          await onChanged();
          setTarget(null);
        }}
      />
      {accounts.length > 0 && (
        <TextButton
          className="text-sm text-muted-foreground"
          disabled={busy}
          onClick={() => {
            abandon();
            setTarget(null);
          }}
        >
          不加了
        </TextButton>
      )}
    </>
  );
}

interface LoginProps {
  kind: DriveKind;
  /** 给这个账号换凭据；不给是新加一个 */
  relogin?: string;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  /** 这一次新加、存进去了还没验过的那个；没有是空串 */
  unverified: string;
  onUnverified: (name: string) => void;
  onDone: () => Promise<void>;
}

/** 一种网盘的登录 */
function Login({ kind, relogin, busy, onBusy, unverified, onUnverified, onDone }: LoginProps) {
  const [problem, setProblem] = useState("");
  const run = async (job: () => Promise<void>) => {
    onBusy(true);
    setProblem("");
    try {
      await job();
    } catch (err) {
      setProblem(apiErrorMessage(err, "没连上，再试一次"));
    } finally {
      onBusy(false);
    }
  };

  /** 存进去不等于能用，真访问一次网盘 */
  const verify = async (name: string) => {
    const result = await api.accounts.check(name);
    if (!result.ok) {
      setProblem(result.message);
      // 凭据不对的拿掉，改了再来。网络、风控是一时的，登录留着
      if (!relogin && result.issue === "auth") await api.accounts.remove(name).then(() => onUnverified(""), () => {});
      return;
    }
    await onDone();
    onUnverified("");
  };
  const save = async (fields: Record<string, string>) => {
    // 名字现问：这一页开着的时候，别处也可能加了账号
    const name = relogin ?? (unverified || newAccountName(kind, (await api.setup.get()).accounts.map((a) => a.name)));
    const account = { name, accountType: kind, ...fields };
    if (relogin || unverified) await api.accounts.update(account);
    else {
      await api.accounts.create(account);
      onUnverified(name);
    }
    await verify(name);
  };

  const Form = { "115": Login115, quark: LoginQuark, openlist: LoginOpenlist, cd2: LoginCd2 }[kind];
  return (
    <Form
      busy={busy}
      problem={problem}
      onSave={(fields) => void run(() => save(fields))}
      onRetry={() => setProblem("")}
      onVerify={unverified ? () => void run(() => verify(unverified)) : undefined}
    />
  );
}

interface LoginFormProps {
  busy: boolean;
  problem: string;
  onSave: (fields: Record<string, string>) => void;
  /** 再来一次：把上次没成的原因收掉 */
  onRetry: () => void;
  /** 登录已经存下了、只是没验成：接着验它 */
  onVerify?: () => void;
}

/** 几种要手填的共用：字段、出错的话、按钮 */
function Fields({ busy, problem, ready, onSubmit, children }: { busy: boolean; problem: string; ready: boolean; onSubmit: () => void; children: React.ReactNode }) {
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
      {problem && <Problem>{problem}</Problem>}
      {busy ? <Working>正在连…</Working> : <Button disabled={!ready}>连上网盘</Button>}
    </form>
  );
}

function Login115(props: LoginFormProps) {
  const { busy, problem, onSave, onRetry } = props;
  const [byHand, setByHand] = useState(false);
  const [cookie, setCookie] = useState("");
  const switchTo = (hand: boolean) => {
    onRetry();
    setByHand(hand);
  };
  if (!byHand) return <Scan {...props} onByHand={() => switchTo(true)} />;
  return (
    <>
      <Fields busy={busy} problem={problem} ready={cookie.trim() !== ""} onSubmit={() => onSave({ cookie: cookie.trim() })}>
        <div className="space-y-2">
          <Label htmlFor="cookie-115">Cookie</Label>
          <SecretInput id="cookie-115" value={cookie} onChange={setCookie} placeholder="UID=…; CID=…; SEID=…" />
          <Note>要 115 手机 App 端登录的那一份。网页版的能看目录，跑不了同步。</Note>
        </div>
      </Fields>
      <TextButton className="text-sm" onClick={() => switchTo(false)}>
        还是扫码吧
      </TextButton>
    </>
  );
}

const COVER = { loading: "正在要二维码…", scanned: "扫到了", expired: "二维码过期了", cancelled: "手机上取消了登录", error: "没拿到二维码" } as const;

/** 二维码直接亮着，不用先点；手机上一确认，账号自己存好，往下走 */
function Scan({ busy, problem, onSave, onRetry, onVerify, onByHand }: LoginFormProps & { onByHand: () => void }) {
  const { app, phase, error, image, start } = useQrcode115((cookie) => onSave({ cookie }));
  const [choosing, setChoosing] = useState(false);
  useEffect(() => {
    void start(QRCODE_APPS[0]!.value);
  }, [start]);

  const cover = busy ? "登录好了" : problem ? "没连上" : phase in COVER ? COVER[phase as keyof typeof COVER] : "";
  const restart = (which: typeof app) => {
    onRetry();
    void start(which);
  };
  const retryable = !busy && (problem !== "" || phase === "expired" || phase === "cancelled" || phase === "error");
  /** 扫过、登录也拿到了，只是没验成：接着验，不用再扫一次 */
  const verify = problem ? onVerify : undefined;
  return (
    <div className="grid gap-5 sm:grid-cols-[184px_1fr] sm:items-center">
      {/* 二维码要对比度，深色主题下也保持白底 */}
      <div className="relative size-[184px] overflow-hidden rounded-lg border bg-white p-2.5">
        {image && (
          // 图是后端内联的 data URL，next/image 不认
          // eslint-disable-next-line @next/next/no-img-element
          <img src={image} alt="115 登录二维码" className="size-full" />
        )}
        {cover && (
          <div className="absolute inset-0 grid place-content-center justify-items-center gap-2.5 bg-card/95 p-3 text-center text-sm font-medium">
            <span role="status">{cover}</span>
            {phase === "scanned" && <span className="font-normal text-muted-foreground">在手机上点「确认登录」</span>}
            {retryable && (
              <Button type="button" variant="outline" size="sm" onClick={verify ?? (() => restart(app))}>
                {verify ? "再试一次" : "换一张"}
              </Button>
            )}
            {verify && !busy && (
              <TextButton className="font-normal" onClick={() => restart(app)}>
                重新扫码
              </TextButton>
            )}
          </div>
        )}
      </div>
      <div className="space-y-2.5">
        <p className="text-base font-medium">用手机上的 115 App 扫一下</p>
        <p className="text-sm text-warning sm:hidden">你正用手机看这一页，扫不了自己屏幕上的码。在电脑上打开这个地址再扫，前面做的都还在。</p>
        <p className="text-sm">{verify ? "登录已经存好了，只是没访问成网盘。点「再试一次」就行，不用重新扫。" : "在手机上确认以后，这里会自己往下走。"}</p>
        {(problem || error) && <Problem>{problem || error}</Problem>}
        {choosing ? (
          <div className="space-y-1.5">
            <Select value={app} onValueChange={(v) => v && restart(v as typeof app)}>
              <SelectTrigger size="sm" className="w-44" aria-label="登录端">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {QRCODE_APPS.map((a) => (
                  <SelectItem key={a.value} value={a.value}>
                    {a.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Note>每个端同时只能登一个。选手机 App 会把手机上的 115 顶下线，别的工具正在用的端也别选。</Note>
          </div>
        ) : (
          <Note>
            占用的是「{QRCODE_APPS.find((a) => a.value === app)?.label}」这个登录端，不会把手机上的 115 顶下线。
            <TextButton onClick={() => setChoosing(true)}>换一个端</TextButton>
          </Note>
        )}
        <TextButton className="text-sm text-muted-foreground" onClick={onByHand}>
          手动填 Cookie
        </TextButton>
      </div>
    </div>
  );
}

function LoginQuark({ busy, problem, onSave }: LoginFormProps) {
  const [cookie, setCookie] = useState("");
  return (
    <Fields busy={busy} problem={problem} ready={cookie.trim() !== ""} onSubmit={() => onSave({ cookie: cookie.trim() })}>
      <div className="space-y-2">
        <Label htmlFor="cookie-quark">Cookie</Label>
        <SecretInput id="cookie-quark" value={cookie} onChange={setCookie} placeholder="浏览器里登录夸克网盘后复制" />
        <Note>浏览器登录 pan.quark.cn，在开发者工具的网络面板里找一个发给 drive-pc.quark.cn 的请求，复制请求头里的 Cookie。</Note>
      </div>
    </Fields>
  );
}

function LoginOpenlist({ busy, problem, onSave }: LoginFormProps) {
  const [v, setV] = useState({ url: "", account: "", password: "" });
  return (
    <Fields busy={busy} problem={problem} ready={Object.values(v).every((x) => x.trim() !== "")} onSubmit={() => onSave({ url: v.url.trim().replace(/\/+$/, ""), account: v.account.trim(), password: v.password })}>
      <div className="space-y-2">
        <Label htmlFor="openlist-url">OpenList 的地址</Label>
        <Input id="openlist-url" value={v.url} onChange={(e) => setV({ ...v, url: e.target.value })} placeholder="http://192.168.1.10:5244" inputMode="url" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="openlist-user">用户名</Label>
          <Input id="openlist-user" value={v.account} onChange={(e) => setV({ ...v, account: e.target.value })} autoComplete="off" />
        </div>
        <div className="space-y-2">
          <Label htmlFor="openlist-password">密码</Label>
          <SecretInput id="openlist-password" value={v.password} onChange={(password) => setV({ ...v, password })} />
        </div>
      </div>
    </Fields>
  );
}

function LoginCd2({ busy, problem, onSave }: LoginFormProps) {
  const [v, setV] = useState({ url: "", apiToken: "" });
  return (
    <Fields busy={busy} problem={problem} ready={v.url.trim() !== "" && v.apiToken.trim() !== ""} onSubmit={() => onSave({ url: v.url.trim(), apiToken: v.apiToken.trim() })}>
      <div className="space-y-2">
        <Label htmlFor="cd2-url">CloudDrive2 的地址</Label>
        <Input id="cd2-url" value={v.url} onChange={(e) => setV({ ...v, url: e.target.value })} placeholder="http://192.168.1.10:19798" inputMode="url" />
      </div>
      <div className="space-y-2">
        <Label htmlFor="cd2-token">API 令牌</Label>
        <SecretInput id="cd2-token" value={v.apiToken} onChange={(apiToken) => setV({ ...v, apiToken })} placeholder="CloudDrive2 设置里「API 令牌」生成的那一串" />
        <Note>生成时勾上「列出文件」和「读取文件」。</Note>
      </div>
    </Fields>
  );
}
