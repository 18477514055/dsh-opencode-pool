// zstdframes.mjs —— 纯 JS 的「多 frame zstd」解压
//
// 【为什么需要它】
// DSH 的会话日志 `session.jsonl.zstd` 是**大量拼接 frame**，不是单个 frame。
// 实测（2026-09-15，4.0 MB 的真实会话文件）：
//   - Node 的 zstdDecompressSync / createZstdDecompress **只解第一个 frame**
//     ⇒ 只吐出 208 字节（会话头），随后要么静默停止、要么报
//        `ZSTD_error_prefix_unknown: Unknown frame descriptor`
//   - 该 Node 构建里**没有**任何 multi-frame 解码开关
//     （把 zlib.constants 里所有 ZSTD_* 都列出来对过，只有 compress/decompress 模式常量）
//   - 系统里**没有 zstd 命令行**
//   - Python 的 compression.zstd 能解（9,083,620 字节），但**从 Node 里 spawn 子进程
//     在本环境被 sandbox 拒绝（EPERM）**，所以不能依赖它
//
// 【做法】
// 按 zstd 帧格式自己切帧，再对每一帧调用 zstdDecompressSync。切帧只需要走一遍
// 帧头与块头（块头里的 Block_Size 是"压缩后大小"），**不需要知道解压后多大**，
// 所以很省内存：
//
//   帧： Magic(4) | Frame_Header(2..14) | Block* | [Content_Checksum(4)]
//   块： Block_Header(3) = Last_Block(1b) | Block_Type(2b) | Block_Size(21b)
//       Block_Type: 0=Raw 1=RLE 2=Compressed 3=Reserved
//       块体长度： Raw = Block_Size；RLE = 1；Compressed = Block_Size
//
// 只要 Block_Size 不撒谎，切帧就是纯算术；对每帧单独解压即可绕开"只解首帧"的限制。

import { constants, zstdDecompressSync } from "node:zlib";

const ZSTD_MAGIC = 0xfd2fb528;          // 小端读出为 28 b5 2f fd
const SKIPPABLE_MAGIC_BASE = 0x184d2a50; // 0x184D2A5? （低 4 位任意）

function readU32LE(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function readU24LE(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) >>> 0;
}

/**
 * 把一个 buffer 里所有拼接的 zstd frame 切出来。
 * @returns {{offset:number, end:number}[]} 每帧的 [offset, end)
 * @throws 帧结构不可解析时抛错（宁可显式失败，也不静默返回半个文件）
 */
export function scanFrames(buf) {
  const frames = [];
  let o = 0;
  const n = buf.length;

  while (o + 4 <= n) {
    const magic = readU32LE(buf, o);

    // 可跳过帧（zstd 规范允许），跳过其声明的长度
    if ((magic & 0xfffffff0) >>> 0 === SKIPPABLE_MAGIC_BASE) {
      if (o + 8 > n) break;
      const size = readU32LE(buf, o + 4);
      const end = o + 8 + size;
      if (end > n) throw new Error(`skippable frame at ${o} claims ${size} bytes, beyond EOF`);
      frames.push({ offset: o, end, skippable: true });
      o = end;
      continue;
    }

    if (magic !== ZSTD_MAGIC) {
      if (frames.length === 0) throw new Error(`not a zstd stream at ${o} (magic=${magic.toString(16)})`);
      // 尾部有垃圾：停下，把已解到的帧交出去（真实日志可能被截断）
      break;
    }

    const h = o + 4;
    if (h + 1 > n) break;
    const fhd = buf[h];
    const fcsFlag = fhd >> 6;          // Frame_Content_Size flag
    const singleSegment = (fhd >> 5) & 1;
    const checksumFlag = (fhd >> 2) & 1;
    const dictIdFlag = fhd & 3;

    let p = h + 1;

    // Window_Descriptor：单段模式下不存在
    if (!singleSegment) p += 1;

    // Dictionary_ID：按 flag 宽度不同（0/1/2/4 字节）
    p += [0, 1, 2, 4][dictIdFlag];

    // Frame_Content_Size：2 字节的情况要 +256
    if (fcsFlag === 0) p += singleSegment ? 1 : 0;
    else if (fcsFlag === 1) p += 2;
    else if (fcsFlag === 2) p += 4;
    else p += 8;

    if (p > n) throw new Error(`frame header at ${o} runs past EOF`);

    // 走块
    let last = false;
    while (!last) {
      if (p + 3 > n) throw new Error(`truncated block header at ${p}`);
      const bh = readU24LE(buf, p);
      p += 3;
      last = (bh & 1) === 1;
      const type = (bh >> 1) & 3;
      const blockSize = bh >> 3;
      if (type === 3) throw new Error(`reserved block type at ${p - 3}`);
      const body = type === 1 ? 1 : blockSize;   // RLE 只占 1 字节
      p += body;
      if (p > n) throw new Error(`block body runs past EOF at ${p}`);
    }

    if (checksumFlag) p += 4;
    if (p > n) throw new Error(`checksum runs past EOF at ${p}`);

    frames.push({ offset: o, end: p });
    o = p;
  }

  return frames;
}

/**
 * 解压一个多 frame 的 zstd buffer，返回拼接后的 Buffer。
 * @param {Buffer} buf
 * @returns {{data: Buffer, frames: number, skippedTail: number}}
 */
export function decompressAllFrames(buf) {
  const frames = scanFrames(buf);
  const parts = [];
  let skippedTail = 0;
  const usable = frames.filter((f) => !f.skippable);
  for (let i = 0; i < usable.length; i++) {
    const f = usable[i];
    const slice = buf.subarray(f.offset, f.end);
    try {
      parts.push(zstdDecompressSync(slice));
    } catch (e) {
      // ★ 最后一帧常常是"正在写入中"的半截帧 —— 丢弃它，但要如实告知调用方
      if (i === usable.length - 1) { skippedTail = 1; break; }
      throw new Error(`frame ${i} at ${f.offset} failed: ${e.message}`);
    }
  }
  return { data: Buffer.concat(parts), frames: usable.length - skippedTail, skippedTail };
}

export const __zstdConstants = constants;
