import { loadMediaUrl } from "../file-loader";
import { t } from "../i18n";
import type { Renderer } from "../types";

export const renderMedia: Renderer = async ({ filePath, host }) => {
  const url = await loadMediaUrl(filePath);
  const isVideo = /\.(mp4|mov|webm|m4v|mkv)$/i.test(filePath);
  const fileName = filePath.split("/").pop() ?? filePath;

  const wrap = document.createElement("div");
  wrap.className = `kfp-media ${isVideo ? "is-video" : "is-audio"}`;

  const title = document.createElement("div");
  title.className = "kfp-media-title";
  title.textContent = fileName;

  const player = document.createElement(isVideo ? "video" : "audio");
  player.controls = true;
  player.preload = "metadata";
  player.src = url;
  if (player instanceof HTMLVideoElement) player.playsInline = true;

  player.addEventListener("error", () => {
    if (wrap.querySelector(".kfp-status")) return;
    const err = document.createElement("div");
    err.className = "kfp-status";
    err.dataset.kind = "error";
    err.textContent = t("mediaUnsupported");
    wrap.appendChild(err);
  });

  wrap.append(title, player);
  host.appendChild(wrap);
};
