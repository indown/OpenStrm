"use client";

import { useState } from "react";
import Link from "next/link";
import { AuthShell } from "@/components/auth-shell";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { apiErrorBody, apiErrorMessage, setToken } from "@/lib/axios";
import { Problem } from "./bits";

const MIN_LENGTH = 8;

/** 新装的第一屏：设管理密码。一个框、默认看得见，不用再输一遍；设完就是登录状态 */
export function Gate({ username, onDone }: { username: string; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(true);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<{ message: string; taken: boolean } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPending(true);
    setProblem(null);
    try {
      setToken((await api.auth.setup(password)).token);
      onDone();
    } catch (err) {
      setProblem({ message: apiErrorMessage(err, "没设成，再试一次"), taken: apiErrorBody(err).code === "SETUP_DONE" });
      setPending(false);
    }
  };

  return (
    <AuthShell title="先设一个管理密码" description={`以后打开这里要用它登录，用户名是 ${username}`}>
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        {/* 密码管理器靠它知道这个密码是哪个用户名的 */}
        <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
        <div className="space-y-2">
          <Label htmlFor="setup-password">密码</Label>
          <InputGroup>
            <InputGroupInput
              id="setup-password"
              type={shown ? "text" : "password"}
              autoComplete="new-password"
              autoFocus
              spellCheck={false}
              autoCapitalize="none"
              placeholder={`至少 ${MIN_LENGTH} 位`}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby="setup-password-note"
            />
            <InputGroupButton onClick={() => setShown((v) => !v)}>{shown ? "隐藏" : "显示"}</InputGroupButton>
          </InputGroup>
          <p id="setup-password-note" className="text-xs text-muted-foreground">
            忘了可以在服务器上用一条命令重设。
          </p>
        </div>
        {problem && (
          <Problem>
            {problem.message}
            {problem.taken && (
              <>
                。{" "}
                <Link href="/login" className="text-brand hover:underline">
                  去登录
                </Link>
              </>
            )}
          </Problem>
        )}
        <Button type="submit" className="w-full" disabled={password.length < MIN_LENGTH || pending}>
          设好，往下走
        </Button>
      </form>
    </AuthShell>
  );
}
