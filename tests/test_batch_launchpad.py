#!/usr/bin/env python3
"""Regression tests for batch launchpad routing & extensible platform registry in scripts/serve_pack.py."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import serve_pack  # noqa: E402


def http_get(base_url: str, path: str) -> tuple[int, str]:
    with urllib.request.urlopen(f"{base_url}{path}", timeout=5) as resp:
        return resp.status, resp.read().decode("utf-8")


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        ws = Path(tmp)
        work_dir = ws / "2 AH领域·Areas" / "2026_万物有数" / "04_作品" / "20261214_测试批量打开"
        pack_dir = work_dir / "04_发布与成片"
        covers_dir = pack_dir / "封面"
        covers_dir.mkdir(parents=True)
        (pack_dir / "发布包_v01.md").write_text("# 测试发布包\n", encoding="utf-8")
        (covers_dir / "封面_3x4_A-测试_v01.png").write_bytes(b"\x89PNG\r\n\x1a\n")

        raw_cfg = {
            "customSiteUrls": {
                "tiktok": ["TikTok", "https://www.tiktok.com/tiktokstudio/upload"],
                "dy": "https://creator.douyin.com/creator-micro/content/upload?custom=1",
            }
        }

        state = serve_pack.BridgeState(
            workspace_root=ws,
            fallback_roots=[],
            initial_pack_dir=None,
            pack_subdirs=list(serve_pack.DEFAULT_PACK_SUBDIRS),
            brand_hints={},
            raw_cfg=raw_cfg,
        )

        server = ThreadingHTTPServer(("127.0.0.1", 0), serve_pack.make_handler(state))
        port = server.server_address[1]
        base_url = f"http://127.0.0.1:{port}"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        try:
            # 1) /api/platforms 合并自定义平台与覆盖链接
            st, body = http_get(base_url, "/api/platforms")
            assert st == 200
            plats = json.loads(body)["platforms"]
            by_short = {p["shortKey"]: p for p in plats}
            assert "tiktok" in by_short and by_short["tiktok"]["url"] == "https://www.tiktok.com/tiktokstudio/upload"
            assert by_short["dy"]["url"].endswith("?custom=1")

            # 2) /open?mode=batch 本地目录存在 -> 返回批量调度页且 local-missing="0"
            qs = urllib.parse.urlencode(
                {
                    "mode": "batch",
                    "dir": "20261214_测试批量打开",
                    "bid": "recBTest001",
                    "project": "测试批量作品",
                    "finder": "0",
                }
            )
            st, html_ok = http_get(base_url, f"/open?{qs}")
            assert st == 200
            assert 'id="ppf-batch-launchpad"' in html_ok
            assert 'data-local-missing="0"' in html_ok
            assert 'data-b-record-id="recBTest001"' in html_ok
            assert 'data-cover-count="1"' in html_ok
            assert "发布包_v01.md" in html_ok

            # 3) /batch 本地目录缺失（NAS 未同步）-> 优雅降级返回 200 且 local-missing="1"
            qs_miss = urllib.parse.urlencode(
                {
                    "dir": "20261214_不存在目录",
                    "bid": "recBTestMissing",
                    "project": "云端兜底作品",
                    "confirm": "1",
                    "finder": "0",
                }
            )
            st, html_miss = http_get(base_url, f"/batch?{qs_miss}")
            assert st == 200
            assert 'id="ppf-batch-launchpad"' in html_miss
            assert 'data-local-missing="1"' in html_miss
            assert 'data-force-confirm="1"' in html_miss
            assert 'data-b-record-id="recBTestMissing"' in html_miss

            # 4) /open?sites=dy,xhs,bili 自动识别多平台并走批量调度页
            qs_sites = urllib.parse.urlencode(
                {
                    "dir": "20261214_测试批量打开",
                    "sites": "dy,xhs,bili",
                    "finder": "0",
                }
            )
            st, html_sites = http_get(base_url, f"/open?{qs_sites}")
            assert st == 200
            assert 'id="ppf-batch-launchpad"' in html_sites
            assert "&quot;dy&quot;" in html_sites and "&quot;xhs&quot;" in html_sites and "&quot;bili&quot;" in html_sites

            # 5) 传统单平台 /open?account=...&cno=... 100% 保持兼容
            qs_single = urllib.parse.urlencode(
                {
                    "dir": "20261214_测试批量打开",
                    "account": "抖音·万物有数",
                    "cno": "C00999",
                    "finder": "0",
                }
            )
            st, html_single = http_get(base_url, f"/open?{qs_single}")
            assert st == 200
            assert 'id="ppf-feishu-launchpad"' in html_single
            assert 'data-c-serial-no="C00999"' in html_single

        finally:
            server.shutdown()
            server.server_close()

    print("✅ All batch launchpad routing, cloud fallback & extensible platform registry tests passed!")


if __name__ == "__main__":
    main()
