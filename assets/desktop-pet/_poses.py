import json, os, collections
m = json.load(open("3d/manifest.json", encoding="utf-8"))
print("poses:", list(m["poses"].keys()))
print("scale:", m.get("scale"), "files:", sorted(os.listdir("3d"))[:20])
c = json.load(open("clips.json", encoding="utf-8"))
use = collections.defaultdict(set)
for name, clip in c["clips"].items():
    for k in clip.get("keys", []):
        if k.get("pose"): use[k["pose"]].add(name)
for pose in sorted(use):
    missing = "" if pose in m["poses"] else "  <== MISSING (fallback %s)" % c["poseFallback"].get(pose, "K1")
    print(pose, "->", ",".join(sorted(use[pose])), missing)
print("pending:", json.dumps(c.get("pendingPoses"), ensure_ascii=False)[:400])
