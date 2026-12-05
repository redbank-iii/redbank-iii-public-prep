// 给一个空的平台放几个示例任务（标记为"示例"），方便第一次打开就能看到任务长什么样。
// 只建任务，不造任何观测数据。用法：node server/seed.mjs [http://127.0.0.1:8787]
const base = process.argv[2] || "http://127.0.0.1:8787";

const EXAMPLES = [
  { title: "SS Cyg 爆发期多站监测", kind: "variable", target_name: "SS Cyg", ra: "21:42:42.80", dec: "+43:35:09.9", filter: "V", exposure_s: 60, cadence_min: 10,
    science_case: "SS Cyg 是最亮的矮新星之一，大约每 50 天爆发一次。爆发上升段只有一两天，单站常因白天或天气漏掉。请各站在可见时段每 10 分钟测一次 V 星等，多站接力补全上升段。" },
  { title: "WASP-12b 凌星计时", kind: "transit", target_name: "WASP-12", ra: "06:30:32.79", dec: "+29:40:20.3", filter: "R", exposure_s: 120, cadence_min: 2, protection_days: 90,
    science_case: "WASP-12b 的轨道周期在缩短（潮汐衰减）。持续积累凌星中心时刻，可以检验周期变化率。需要覆盖整个凌星（约 3 小时）加前后各 30 分钟基线。" },
  { title: "暂现源快速跟进（常设）", kind: "transient", target_name: "按警报指定", ra: "00:00:00", dec: "+00:00:00",
    science_case: "常设任务：收到新星、超新星、GRB 光学余辉警报后，由发起人更新目标坐标，能看到的站点尽快拍摄。数据不设保护期，立即公开。" },
  { title: "北天银河星野拼图", kind: "wide", target_name: "北天银河", science_case: "各站用广角镜头拍自己那片天空和地景，网络把重叠的天区配准拼接，做一张由许多地方共同完成的银河全景。" },
];

for (const c of EXAMPLES) {
  const r = await fetch(base + "/api/campaigns", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...c, example: true }) });
  const j = await r.json();
  console.log(r.ok ? `✓ ${j.campaign.title}  ${j.campaign.id}` : `✗ ${c.title}: ${j.error}`);
}
