import { muxDriverParts } from "./admission.ts";
import driver from "./mux-driver.py" with { type: "text" };
import launch from "./mux-launch.py" with { type: "text" };

const sources: Record<string, string> = {
  "mux-driver.py": driver,
  "mux-launch.py": launch,
};

export default muxDriverParts.map((part) => sources[part]).join("\n");
