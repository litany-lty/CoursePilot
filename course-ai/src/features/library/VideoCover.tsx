import { Film } from "lucide-react";
import { qk } from "@/lib/queryKeys";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";

const MAX_COVER_CACHE_BYTES = 16 * 1024 * 1024;
const coverByteSizes = new Map<string, number>();
let totalCoverBytes = 0;

function trackCoverBytes(videoId: string, byteLength: number, evict: (id: string) => void) {
  if (coverByteSizes.has(videoId)) {
    totalCoverBytes -= coverByteSizes.get(videoId) ?? 0;
    coverByteSizes.delete(videoId);
  }
  coverByteSizes.set(videoId, byteLength);
  totalCoverBytes += byteLength;
  for (const [oldestId, size] of coverByteSizes.entries()) {
    if (totalCoverBytes <= MAX_COVER_CACHE_BYTES || coverByteSizes.size <= 1) break;
    if (oldestId === videoId) continue;
    coverByteSizes.delete(oldestId);
    totalCoverBytes -= size;
    evict(oldestId);
  }
}

/** 视频封面（首帧）。后端按需用 ffmpeg 截首帧并缓存；加载中/失败回退到图标。
 *  字节走 Query 缓存（总量上限 16 MiB）：首页 ↔ 工作台切换整区重挂时，
 *  封面直接取缓存，不再每次全量走一遍 IPC。 */
export function VideoCover({
  videoId,
  className,
  internalOnly = true,
}: {
  videoId: string;
  className: string;
  internalOnly?: boolean;
}) {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: internalOnly
      ? ([...qk.videoCover(videoId), "internal"] as const)
      : qk.videoCover(videoId),
    queryFn: () => ipc.videos.cover(videoId, internalOnly),
    staleTime: Infinity,
    gcTime: 10 * 60_000,
    retry: false,
  });
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    const bytes = new Uint8Array(data);
    if (bytes.byteLength === 0) return;
    trackCoverBytes(videoId, bytes.byteLength, (evictedId) => {
      qc.removeQueries({ queryKey: qk.videoCover(evictedId), exact: true });
    });
    const objectUrl = URL.createObjectURL(
      new Blob([bytes], { type: "image/jpeg" }),
    );
    setSrc(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
      setSrc(null);
    };
  }, [data, qc, videoId]);

  if (!src) {
    return (
      <div
        className={`flex items-center justify-center bg-[var(--surface-card-hover)] ${className}`}
      >
        <Film className="h-4 w-4 text-[var(--text-faint)]" />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      className={`object-cover ${className}`}
    />
  );
}
