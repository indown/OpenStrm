import assert from "node:assert/strict";
import { test } from "node:test";
import { hostDirOf } from "./host-path.js";

const ROOT = "172 106 0:65 / / rw,relatime - overlay overlay rw,lowerdir=/x";
const hosts = (device: string, root: string) => `184 172 ${device} ${root} /etc/hosts rw,relatime - ext4 /dev/vda1 rw`;

test("普通 Linux：数据目录和 Docker 在同一块根盘上，路径是完整的", () => {
  const info = [ROOT, "180 172 254:1 /root/openstrm/data /app/data rw,relatime - ext4 /dev/vda1 rw", hosts("254:1", "/var/lib/docker/containers/ab/hosts")].join("\n");
  assert.deepEqual(hostDirOf(info, "/app/data"), { host: "/root/openstrm/data", tail: ["root", "openstrm", "data"] });
});

test("NAS：数据盘单独挂在 /volume1，容器里看不出这一截，只给后几段", () => {
  const info = [ROOT, "180 172 0:40 /@syno/docker/openstrm/data /app/data rw - btrfs /dev/mapper/cachedev_0 rw", hosts("0:40", "/@docker/containers/ab/hosts")].join("\n");
  assert.deepEqual(hostDirOf(info, "/app/data"), { host: "", tail: ["@syno", "docker", "openstrm", "data"] });
});

test("数据目录和 Docker 不在同一块盘：来源写的不是完整路径，不能当真", () => {
  const info = [ROOT, "180 172 8:17 /openstrm/data /app/data rw - ext4 /dev/sdb1 rw", hosts("254:1", "/var/lib/docker/containers/ab/hosts")].join("\n");
  assert.equal(hostDirOf(info, "/app/data").host, "");
});

test("Docker Desktop：macOS 按共享进来的顶层目录拼，Windows 按盘符拼", () => {
  const mac = [ROOT, "181 172 0:52 /me/open\\040strm/data /app/data rw - fakeowner /run/host_mark/Users rw,fakeowner"].join("\n");
  assert.equal(hostDirOf(mac, "/app/data").host, "/Users/me/open strm/data");
  const windows = [ROOT, "181 172 0:52 /Users/me/openstrm/data /app/data rw - 9p C:\\134 rw"].join("\n");
  assert.equal(hostDirOf(windows, "/app/data").host, "C:\\Users\\me\\openstrm\\data");
});

test("只挂了上一级：剩下的几段接在后面", () => {
  const info = [ROOT, "180 172 254:1 /srv/openstrm /app rw - ext4 /dev/vda1 rw", hosts("254:1", "/var/lib/docker/containers/ab/hosts")].join("\n");
  assert.equal(hostDirOf(info, "/app/data").host, "/srv/openstrm/data");
});

test("没挂出来的目录：宿主机上没有对应的地方；不在容器里跑的就是它自己", () => {
  assert.deepEqual(hostDirOf(ROOT, "/app/data"), { host: "", tail: [] });
  assert.equal(hostDirOf("22 1 254:1 / / rw - ext4 /dev/vda1 rw", "/home/me/data").host, "/home/me/data");
});
