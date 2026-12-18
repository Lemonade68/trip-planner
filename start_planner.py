"""Personal trip planner local server with static hosting & JSON auto-save. Python 3.8+, stdlib only."""
import argparse
import json
import os
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
TRIPS_DIR = DATA_DIR / "trips"
INDEX_PATH = DATA_DIR / "index.json"
CACHE_PATH = ROOT / ".search-cache.json"
KEYS_PATH = ROOT / ".api-keys.json"

HEADERS = {
    "User-Agent": "PersonalTripPlanner/2.0 (local itinerary editor & address search)",
    "Accept": "application/json",
}
ALLOWED_EXTS = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json; charset=utf-8",
}
TRIP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,60}$")

SEARCH_LOCK = threading.Lock()
DATA_LOCK = threading.Lock()
LAST_REQ_BY_PROVIDER = {}
PROVIDER_INTERVAL = {"nominatim": 1.05, "photon": 0.25, "kakao": 0.15}

try:
    CACHE = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
    if not isinstance(CACHE, dict):
        CACHE = {}
except (OSError, ValueError):
    CACHE = {}


def get_kakao_key():
    env_key = os.environ.get("KAKAO_REST_API_KEY", "").strip()
    if env_key:
        return env_key
    try:
        if KEYS_PATH.is_file():
            obj = json.loads(KEYS_PATH.read_text(encoding="utf-8"))
            if isinstance(obj, dict):
                return str(obj.get("kakao_rest_api_key") or "").strip()
    except (OSError, ValueError):
        pass
    return ""


def get_json(base, params, extra_headers=None, provider="default"):
    interval = PROVIDER_INTERVAL.get(provider, 0.5)
    last = LAST_REQ_BY_PROVIDER.get(provider, 0.0)
    elapsed = time.monotonic() - last
    if elapsed < interval:
        time.sleep(interval - elapsed)
    LAST_REQ_BY_PROVIDER[provider] = time.monotonic()
    req = urllib.request.Request(
        base + "?" + urllib.parse.urlencode(params),
        headers={**HEADERS, **(extra_headers or {})},
    )
    with urllib.request.urlopen(req, timeout=12) as response:
        return json.loads(response.read(2_000_000).decode("utf-8"))


def kakao_keyword(q, lat=None, lon=None):
    key = get_kakao_key()
    if not key:
        return []
    params = {"query": q, "size": 8}
    if lat is not None and lon is not None:
        params["y"] = f"{lat:.5f}"
        params["x"] = f"{lon:.5f}"
        params["sort"] = "accuracy"
    obj = get_json(
        "https://dapi.kakao.com/v2/local/search/keyword.json",
        params,
        extra_headers={"Authorization": f"KakaoAK {key}"},
        provider="kakao",
    )
    out = []
    for d in obj.get("documents", []):
        try:
            out.append(
                {
                    "name": d.get("place_name") or q,
                    "localName": d.get("place_name") or "",
                    "address": d.get("road_address_name") or d.get("address_name") or "",
                    "lat": float(d["y"]),
                    "lon": float(d["x"]),
                    "source": "Kakao Local",
                }
            )
        except (KeyError, TypeError, ValueError):
            continue
    return out


def kakao_address(q):
    key = get_kakao_key()
    if not key:
        return []
    obj = get_json(
        "https://dapi.kakao.com/v2/local/search/address.json",
        {"query": q, "size": 5},
        extra_headers={"Authorization": f"KakaoAK {key}"},
        provider="kakao",
    )
    out = []
    for d in obj.get("documents", []):
        try:
            road = d.get("road_address") or {}
            name = road.get("building_name") or d.get("address_name") or q
            out.append(
                {
                    "name": name,
                    "address": d.get("address_name") or q,
                    "lat": float(d["y"]),
                    "lon": float(d["x"]),
                    "source": "Kakao Address",
                }
            )
        except (KeyError, TypeError, ValueError):
            continue
    return out


def photon(q, lat=None, lon=None, bbox=None):
    params = {"q": q, "limit": 8}
    if lat is not None and lon is not None:
        params["lat"] = f"{lat:.5f}"
        params["lon"] = f"{lon:.5f}"
    if bbox:
        params["bbox"] = bbox
    obj = get_json("https://photon.komoot.io/api/", params, provider="photon")
    out = []
    for f in obj.get("features", []):
        try:
            lng_v, lat_v = f["geometry"]["coordinates"]
            p = f.get("properties", {})
            name = (
                p.get("name")
                or " ".join(str(y) for y in (p.get("street"), p.get("housenumber")) if y)
                or p.get("locality")
                or q
            )
            address = ", ".join(
                str(p[k])
                for k in ("housenumber", "street", "locality", "district", "city", "country")
                if p.get(k)
            )
            out.append(
                {
                    "name": name,
                    "address": address,
                    "lat": float(lat_v),
                    "lon": float(lng_v),
                    "source": "Photon / OpenStreetMap",
                }
            )
        except (KeyError, TypeError, ValueError):
            continue
    return out


def nominatim(q, lat=None, lon=None, bbox=None):
    params = {"q": q, "format": "jsonv2", "limit": 8, "accept-language": "zh-CN,ko,en"}
    if bbox:
        parts = bbox.split(",")
        if len(parts) == 4:
            # bbox is minLon,minLat,maxLon,maxLat; Nominatim viewbox is left,top,right,bottom
            params["viewbox"] = f"{parts[0]},{parts[3]},{parts[2]},{parts[1]}"
    elif lat is not None and lon is not None:
        params["viewbox"] = f"{lon - 0.35:.4f},{lat + 0.25:.4f},{lon + 0.35:.4f},{lat - 0.25:.4f}"
    obj = get_json("https://nominatim.openstreetmap.org/search", params, provider="nominatim")
    out = []
    for p in obj:
        try:
            addr = p.get("display_name") or q
            out.append(
                {
                    "name": p.get("name") or addr.split(",")[0],
                    "address": addr,
                    "lat": float(p["lat"]),
                    "lon": float(p["lon"]),
                    "source": "Nominatim / OpenStreetMap",
                }
            )
        except (KeyError, TypeError, ValueError):
            continue
    return out


CITY_PREFIX_RE = re.compile(r"(서울|부산|인천|대구|대전|광주|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주)")
ROAD_NUM_RE = re.compile(r"([가-힣A-Za-z0-9]+(?:대로|로|길)\s*\d+(?:-\d+)?)")
ROAD_ONLY_RE = re.compile(r"([가-힣A-Za-z0-9]+(?:대로|로|길))")
BRACKET_RE = re.compile(r"^(.*?)\s*[（(]([^()（）]+)[）)]\s*$")
HANGUL_RE = re.compile(r"[가-힣]")


def strip_floor_noise(text):
    s = str(text or "")
    s = re.sub(r"지하\s*\d*\s*층", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"\d+\s*층", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"\d+\s*호", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"\bB\d+F?\b", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"\b\d+\s*(?:F|st|nd|rd|th)\s*(?:floor)?\b", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"地下\s*\d*\s*层", " ", s)
    s = re.sub(r"\d+\s*[楼层]", " ", s)
    s = re.sub(r"\s+", " ", s).strip(" ,，")
    return s


def analyze_search_query(raw_q, lat=None, lon=None):
    raw = str(raw_q or "").strip()
    if not raw:
        return {"storeName": "", "rawAddress": "", "candidates": []}

    in_seoul = (
        lat is not None
        and lon is not None
        and 37.4 <= lat <= 37.72
        and 126.7 <= lon <= 127.2
    )
    m = BRACKET_RE.match(raw)
    store_name = m.group(1).strip() if m else ""
    bracket_text = m.group(2).strip() if m else ""
    raw_address = bracket_text

    target_for_addr = bracket_text or raw
    cleaned_target = strip_floor_noise(target_for_addr)
    has_floor_noise = cleaned_target != target_for_addr
    m_road_num = ROAD_NUM_RE.search(cleaned_target)
    m_road_only = ROAD_ONLY_RE.search(cleaned_target)
    road_with_num = re.sub(r"\s+", " ", m_road_num.group(1)).strip() if m_road_num else ""
    road_only = m_road_only.group(1).strip() if m_road_only else ""

    candidates = []
    seen = set()

    def push(q_str, kind, label_name=None, raw_addr=None, approximate=False):
        clean_q = str(q_str or "").strip()
        if not clean_q:
            return
        k = clean_q.casefold()
        if k in seen:
            return
        seen.add(k)
        candidates.append(
            {
                "q": clean_q,
                "kind": kind,
                "labelName": store_name if label_name is None else label_name,
                "rawAddress": raw_address if raw_addr is None else raw_addr,
                "approximate": bool(approximate),
            }
        )

    if bracket_text or has_floor_noise or road_with_num:
        if road_with_num:
            if CITY_PREFIX_RE.search(cleaned_target):
                push(cleaned_target, "address")
            elif in_seoul:
                push(f"서울 {road_with_num}", "address")
            push(road_with_num, "address")
        if cleaned_target and cleaned_target != road_with_num:
            if HANGUL_RE.search(cleaned_target) and not CITY_PREFIX_RE.search(cleaned_target) and in_seoul:
                push(f"서울 {cleaned_target}", "address")
            push(cleaned_target, "address")
        if store_name:
            push(store_name, "name", label_name=store_name, raw_addr=raw_address)
        if not bracket_text and not has_floor_noise:
            push(raw, "raw", label_name="", raw_addr="")
        if road_only and road_only != road_with_num:
            street_q = f"서울 {road_only}" if (in_seoul and not CITY_PREFIX_RE.search(road_only)) else road_only
            push(street_q, "street", approximate=True)
    else:
        push(raw, "raw", label_name="", raw_addr="")

    return {"storeName": store_name, "rawAddress": raw_address, "candidates": candidates}


def enrich_results(items, cand):
    out = []
    for item in items:
        r = dict(item)
        label = cand.get("labelName") or ""
        raw_addr = cand.get("rawAddress") or ""
        kind = cand.get("kind")
        if label:
            r["localName"] = r.get("localName") or label
            if kind in ("address", "street"):
                r["name"] = label
                if raw_addr and raw_addr not in (r.get("address") or ""):
                    r["address"] = f"{raw_addr} ({r['address']})" if r.get("address") else raw_addr
                prefix = f"街道近似定位 ({cand['q']})" if cand.get("approximate") else f"地址定位 ({cand['q']})"
                r["source"] = f"{prefix} · {r.get('source', '')}"
        elif kind in ("address", "street"):
            prefix = f"街道近似定位 ({cand['q']})" if cand.get("approximate") else f"地址清洗定位 ({cand['q']})"
            r["source"] = f"{prefix} · {r.get('source', '')}"
        if cand.get("approximate"):
            r["approximate"] = True
        out.append(r)
    return out


def search(q, lat=None, lon=None, bbox=None):
    bias = bbox or (f"{lat:.2f},{lon:.2f}" if lat is not None and lon is not None else "global")
    kakao_tag = "k1" if get_kakao_key() else "k0"
    key = f"{q.casefold()}|{bias}|{kakao_tag}"
    with SEARCH_LOCK:
        if key in CACHE:
            return CACHE[key]

        analyzed = analyze_search_query(q, lat=lat, lon=lon)
        errors = []
        any_success = False

        # 1. Optional Kakao Local API (highest accuracy for Korean stores)
        if get_kakao_key():
            for cand in analyzed["candidates"][:2]:
                try:
                    data = (
                        kakao_address(cand["q"])
                        if cand["kind"] == "address"
                        else kakao_keyword(cand["q"], lat=lat, lon=lon)
                    )
                    any_success = True
                    if data:
                        enriched = enrich_results(data, cand)
                        CACHE[key] = enriched
                        try:
                            CACHE_PATH.write_text(json.dumps(CACHE, ensure_ascii=False), encoding="utf-8")
                        except OSError:
                            pass
                        return enriched
                except Exception as exc:
                    errors.append(f"Kakao: {exc}")

        # 2. Smart query fallback across Nominatim / Photon
        for cand in analyzed["candidates"][:4]:
            order = (
                (("Nominatim", nominatim), ("Photon", photon))
                if cand["kind"] in ("address", "street")
                else (("Photon", photon), ("Nominatim", nominatim))
            )
            for name, provider in order:
                try:
                    data = provider(cand["q"], lat=lat, lon=lon, bbox=bbox)
                    any_success = True
                    if data:
                        enriched = enrich_results(data, cand)
                        CACHE[key] = enriched
                        try:
                            CACHE_PATH.write_text(json.dumps(CACHE, ensure_ascii=False), encoding="utf-8")
                        except OSError:
                            pass
                        return enriched
                except Exception as exc:
                    errors.append(f"{name}: {exc}")

        if any_success:
            return []
        raise RuntimeError("; ".join(errors)[:350])


def atomic_write_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def read_index():
    if INDEX_PATH.is_file():
        return json.loads(INDEX_PATH.read_text(encoding="utf-8"))
    return {"defaultTripId": "", "trips": []}


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def detect_lan_ip():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except OSError:
        return None


class Handler(BaseHTTPRequestHandler):
    def valid_host(self):
        host_header = self.headers.get("Host", "").lower()
        port = str(self.server.server_port)
        bind_host = getattr(self.server, "bind_host", "127.0.0.1")
        if bind_host in ("127.0.0.1", "localhost"):
            return host_header in (f"127.0.0.1:{port}", f"localhost:{port}")
        # When explicitly exposed on LAN (--host 0.0.0.0), still enforce matching port and valid host chars
        return bool(host_header) and host_header.endswith(f":{port}")

    def is_trusted_client(self):
        return (
            self.headers.get("X-Trip-Planner") == "1"
            and self.headers.get("Sec-Fetch-Site") != "cross-site"
        )

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def serve_static(self, rel_path: str):
        clean = urllib.parse.unquote(rel_path).lstrip("/")
        if not clean:
            clean = "index.html"
        elif clean == "legacy":
            clean = "planner.html"

        parts = Path(clean).parts
        if not parts or any(p in ("", ".", "..") or p.startswith(".") for p in parts):
            self.send_json({"error": "forbidden"}, 403)
            return

        target = (ROOT / clean).resolve()
        try:
            target.relative_to(ROOT.resolve())
        except ValueError:
            self.send_json({"error": "forbidden"}, 403)
            return

        mime = ALLOWED_EXTS.get(target.suffix.lower())
        if not mime or not target.is_file():
            self.send_json({"error": "not found"}, 404)
            return

        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not self.valid_host():
            self.send_json({"error": "invalid host"}, 403)
            return
        u = urllib.parse.urlsplit(self.path)
        if u.path == "/api/health":
            self.send_json({"ok": True, "mode": "local", "writable": True, "kakaoEnabled": bool(get_kakao_key())})
        elif u.path == "/api/search":
            if not self.is_trusted_client():
                self.send_json({"error": "request must come from local planner"}, 403)
                return
            qs = urllib.parse.parse_qs(u.query)
            q = qs.get("q", [""])[0].strip()
            if not q or len(q) > 200:
                self.send_json({"error": "invalid query"}, 400)
                return
            lat = lon = None
            try:
                if "lat" in qs and "lon" in qs:
                    lat = float(qs["lat"][0])
                    lon = float(qs["lon"][0])
                    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                        lat = lon = None
            except ValueError:
                lat = lon = None
            bbox = qs.get("bbox", [None])[0]
            if bbox:
                parts = bbox.split(",")
                try:
                    if len(parts) != 4 or not all(abs(float(x)) <= 180 for x in parts):
                        bbox = None
                except ValueError:
                    bbox = None
            try:
                data = search(q, lat=lat, lon=lon, bbox=bbox)
                self.send_json({"results": data})
            except Exception as e:
                self.send_json({"error": str(e)}, 502)
        elif u.path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
        else:
            self.serve_static(u.path)

    def do_PUT(self):
        if not self.valid_host():
            self.send_json({"error": "invalid host"}, 403)
            return
        if not self.is_trusted_client():
            self.send_json({"error": "forbidden"}, 403)
            return
        u = urllib.parse.urlsplit(self.path)
        if not u.path.startswith("/api/trips/"):
            self.send_json({"error": "not found"}, 404)
            return
        trip_id = u.path[len("/api/trips/"):].strip("/")
        if not TRIP_ID_RE.match(trip_id):
            self.send_json({"error": "invalid trip id"}, 400)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_json({"error": "invalid content-length"}, 400)
            return
        if length <= 0 or length > 5_000_000:
            self.send_json({"error": "payload size out of range"}, 400)
            return
        try:
            raw = self.rfile.read(length).decode("utf-8")
            trip_obj = json.loads(raw)
        except (UnicodeDecodeError, ValueError):
            self.send_json({"error": "invalid json"}, 400)
            return
        if not isinstance(trip_obj, dict) or not isinstance(trip_obj.get("days"), list) or not isinstance(trip_obj.get("places"), dict):
            self.send_json({"error": "invalid trip schema"}, 400)
            return

        trip_obj["id"] = trip_id
        trip_file = TRIPS_DIR / f"{trip_id}.json"
        updated_at = now_iso()

        with DATA_LOCK:
            atomic_write_json(trip_file, trip_obj)
            idx = read_index()
            trips = idx.get("trips") if isinstance(idx.get("trips"), list) else []
            entry = {
                "id": trip_id,
                "title": str(trip_obj.get("title") or trip_id),
                "subtitle": str(trip_obj.get("subtitle") or ""),
                "file": f"data/trips/{trip_id}.json",
                "updatedAt": updated_at,
            }
            replaced = False
            for i, item in enumerate(trips):
                if item.get("id") == trip_id:
                    trips[i] = entry
                    replaced = True
                    break
            if not replaced:
                trips.append(entry)
            idx["trips"] = trips
            if not idx.get("defaultTripId"):
                idx["defaultTripId"] = trip_id
            atomic_write_json(INDEX_PATH, idx)

        self.send_json({"ok": True, "id": trip_id, "updatedAt": updated_at})

    def do_DELETE(self):
        if not self.valid_host():
            self.send_json({"error": "invalid host"}, 403)
            return
        if not self.is_trusted_client():
            self.send_json({"error": "forbidden"}, 403)
            return
        u = urllib.parse.urlsplit(self.path)
        if not u.path.startswith("/api/trips/"):
            self.send_json({"error": "not found"}, 404)
            return
        trip_id = u.path[len("/api/trips/"):].strip("/")
        if not TRIP_ID_RE.match(trip_id):
            self.send_json({"error": "invalid trip id"}, 400)
            return

        with DATA_LOCK:
            idx = read_index()
            trips = idx.get("trips") if isinstance(idx.get("trips"), list) else []
            remaining = [t for t in trips if t.get("id") != trip_id]
            if len(remaining) == len(trips):
                self.send_json({"error": "trip not found"}, 404)
                return
            if not remaining:
                self.send_json({"error": "cannot delete the last trip"}, 400)
                return
            idx["trips"] = remaining
            if idx.get("defaultTripId") == trip_id:
                idx["defaultTripId"] = remaining[0]["id"]
            atomic_write_json(INDEX_PATH, idx)
            trip_file = TRIPS_DIR / f"{trip_id}.json"
            if trip_file.is_file():
                trip_file.unlink()

        self.send_json({"ok": True, "defaultTripId": idx["defaultTripId"]})

    def log_message(self, fmt, *args):
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    if not (ROOT / "index.html").is_file():
        sys.exit("index.html not found in project root.")

    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError:
        sys.exit(f"Port {args.port} unavailable. Run: python start_planner.py --port 8766")

    server.bind_host = args.host
    open_host = "127.0.0.1" if args.host in ("0.0.0.0", "::") else args.host
    url = f"http://{open_host}:{server.server_port}/"
    print("Trip planner running at:", url, flush=True)
    if args.host == "0.0.0.0":
        lan = detect_lan_ip()
        if lan:
            print(f"Phone / LAN preview:    http://{lan}:{server.server_port}/", flush=True)
    print("Keep this window open. Press Ctrl+C to stop.", flush=True)

    if not args.no_browser:
        threading.Timer(0.25, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
