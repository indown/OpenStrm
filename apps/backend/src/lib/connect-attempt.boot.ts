/**
 * 进程入口的 import：一启动就把每个地址的连接等待放宽（见 connect-attempt.ts）。
 * 单独一个文件，是为了测试能 import connect-attempt.ts 里的函数而不动全局的默认值
 */
import { raiseConnectAttemptTimeout } from "./connect-attempt.js";

raiseConnectAttemptTimeout();
