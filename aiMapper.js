// ============================================================================
// AI VISION AUTO-MAPPER (PROTOTYPE 1 VISION PIPELINE + SAFE FALLBACK)
// ============================================================================

const GEMINI_VISION_API_KEY = "AQ.Ab8RN6I4v986VXPfbQof6UBc0pdjsStcBXIx8AmzEwwTHm2ziw";

const algoGraphSchema = {
  type: "OBJECT",
  properties: {
    pixelsPerMeter: { type: "INTEGER" },
    nodes: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING" },
          name: { type: "STRING" },
          x: { type: "INTEGER" },
          y: { type: "INTEGER" },
          isHallway: { type: "BOOLEAN" },
          type: { type: "STRING" }
        },
        required: ["id", "name", "x", "y", "isHallway"]
      }
    },
    edges: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          from: { type: "STRING" },
          to: { type: "STRING" }
        },
        required: ["from", "to"]
      }
    }
  },
  required: ["pixelsPerMeter", "nodes", "edges"]
};

function flattenImageToJpegBase64(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxWidth = 800;
      const scale = Math.min(1, maxWidth / (img.width || 800));
      const c = document.createElement("canvas");
      c.width = Math.round((img.width || 800) * scale);
      c.height = Math.round((img.height || 600) * scale);

      const g = c.getContext("2d");
      g.fillStyle = "#FFFFFF";
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);

      resolve(c.toDataURL("image/jpeg", 0.8).split(",")[1]);
    };
    img.onerror = () => reject(new Error("Could not decode uploaded floor plan image."));
    img.src = dataUrl;
  });
}

async function fetchWithTimeout(url, options, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getRankedVisionModels(apiKey) {
  const cached = sessionStorage.getItem("cached_gemini_vision_models");
  if (cached) {
    return JSON.parse(cached);
  }

  const listRes = await fetchWithTimeout(
    "https://generativelanguage.googleapis.com/v1beta/models",
    { headers: { "x-goog-api-key": apiKey } },
    10000
  );

  if (!listRes.ok) {
    const errData = await listRes.json().catch(() => ({}));
    throw new Error(errData.error?.message || `HTTP ${listRes.status}`);
  }

  const listData = await listRes.json();
  const excludedTypes = ["tts", "audio", "live", "image", "embedding", "aqa", "robotics", "thinking"];

  const validModels = (listData.models || []).filter((m) => {
    const name = (m.name || "").toLowerCase();
    const supportsGenerate = (m.supportedGenerationMethods || []).includes("generateContent");
    const isExcluded = excludedTypes.some((word) => name.includes(word));
    return name.includes("gemini") && supportsGenerate && !isExcluded;
  });

  const scoreModel = (m) => {
    const n = m.name.toLowerCase();
    if (n.includes("2.5-flash") && !n.includes("lite") && !n.includes("preview")) return 1;
    if (n.includes("flash") && !n.includes("lite") && !n.includes("preview")) return 2;
    if (n.includes("flash-lite") && !n.includes("preview")) return 3;
    if (n.includes("flash")) return 4;
    return 5;
  };
  validModels.sort((a, b) => scoreModel(a) - scoreModel(b));

  const rankedNames = validModels.map((m) => m.name);
  if (rankedNames.length > 0) {
    sessionStorage.setItem("cached_gemini_vision_models", JSON.stringify(rankedNames));
  }
  return rankedNames;
}

async function callGeminiVision(apiKey, prompt, cleanBase64, onProgress) {
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  const headers = {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey
  };

  const rankedModels = await getRankedVisionModels(apiKey);
  if (rankedModels.length === 0) {
    throw new Error("No vision-capable Gemini model available for this key.");
  }

  let lastError = "Vision model request failed";
  for (const modelName of rankedModels.slice(0, 3)) {
    if (onProgress) {
      onProgress(`Mapping floor plan with ${modelName.replace("models/", "")}...`);
    }

    const generationConfig = {
      response_mime_type: "application/json",
      response_schema: algoGraphSchema,
      temperature: 0.1
    };

    if (modelName.toLowerCase().includes("2.5-flash") && !modelName.toLowerCase().includes("lite")) {
      generationConfig.thinking_config = { thinking_budget: 512 };
    }

    try {
      const res = await fetchWithTimeout(
        `${baseUrl}/${modelName}:generateContent`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: prompt },
                  { inline_data: { mime_type: "image/jpeg", data: cleanBase64 } }
                ]
              }
            ],
            generationConfig
          })
        },
        25000
      );

      const data = await res.json();
      if (res.ok) {
        return data;
      }

      lastError = data.error?.message || `HTTP ${res.status}`;
      if (res.status !== 503 && res.status !== 429) {
        throw new Error(lastError);
      }
      await new Promise((r) => setTimeout(r, 1200));
    } catch (err) {
      lastError = err.name === "AbortError" ? `${modelName} timed out` : err.message;
    }
  }

  throw new Error(lastError);
}

function sanitizeVisionGraph(rawGraph, floor) {
  const idMap = new Map();
  const cleanNodes = (rawGraph.nodes || []).map((n, index) => {
    const rawId = (n.id || `n${index + 1}`).trim();
    const scopedId = `${floor.id}_${rawId}_${index}`;
    idMap.set(rawId, scopedId);
    idMap.set(scopedId, scopedId);

    const rawX = Number(n.x);
    const rawY = Number(n.y);
    const normX = Number.isFinite(rawX) ? rawX : 500;
    const normY = Number.isFinite(rawY) ? rawY : 500;

    const scaledX = Math.round((normX / 1000) * 900);
    const scaledY = Math.round((normY / 1000) * 600);

    const isHallway = Boolean(n.isHallway);
    let nodeType = "room";
    const explicitType = (n.type || "").toLowerCase();
    if (explicitType.includes("stair") || explicitType.includes("lift") || explicitType.includes("elev") || /stair|lift|elev/i.test(n.name || "")) {
      nodeType = "stairs";
    } else if (isHallway || explicitType.includes("hall") || explicitType.includes("corridor")) {
      nodeType = "hallway";
    }

    return {
      id: scopedId,
      floorId: floor.id,
      name: (n.name || (nodeType === "hallway" ? `Corridor ${index + 1}` : `Location ${index + 1}`)).trim(),
      x: Math.max(30, Math.min(870, scaledX)),
      y: Math.max(30, Math.min(570, scaledY)),
      type: nodeType
    };
  });

  const cleanEdges = [];
  const seenPairs = new Set();

  (rawGraph.edges || []).forEach((e) => {
    const fromId = idMap.get((e.from || "").trim());
    const toId = idMap.get((e.to || "").trim());
    if (!fromId || !toId || fromId === toId) return;
    const key = fromId < toId ? `${fromId}--${toId}` : `${toId}--${fromId}`;
    if (!seenPairs.has(key)) {
      seenPairs.add(key);
      cleanEdges.push({ from: fromId, to: toId });
    }
  });

  // Ensure no isolated nodes remain
  if (cleanNodes.length > 1) {
    cleanNodes.forEach((node) => {
      const connected = cleanEdges.some((ed) => ed.from === node.id || ed.to === node.id);
      if (!connected) {
        let nearest = null;
        let minDist = Infinity;
        cleanNodes.forEach((other) => {
          if (other.id === node.id) return;
          const d = Math.hypot(other.x - node.x, other.y - node.y);
          if (d < minDist) {
            minDist = d;
            nearest = other;
          }
        });
        if (nearest) {
          const key = node.id < nearest.id ? `${node.id}--${nearest.id}` : `${nearest.id}--${node.id}`;
          if (!seenPairs.has(key)) {
            seenPairs.add(key);
            cleanEdges.push({ from: node.id, to: nearest.id });
          }
        }
      }
    });
  }

  return {
    pixelsPerMeter: Math.max(1, Number(rawGraph.pixelsPerMeter) || floor.pixelsPerMeter || 20),
    nodes: cleanNodes,
    edges: cleanEdges
  };
}

window.geminiVisionMapFloor = async function (imageDataUrl, floor, onProgress) {
  const cleanBase64 = await flattenImageToJpegBase64(imageDataUrl);
  const prompt = `
    Analyze this floor plan ("${floor.name}") thoroughly from top-left (0,0) to bottom-right (1000,1000) using a normalized 0-1000 coordinate system.
    1. Detect every named room, lab, office, entrance, and landmark with "isHallway": false (and "type": "room"). Place (x, y) on its label or doorway.
    2. Detect stairs, elevators, or vertical shafts with "type": "stairs" and "isHallway": false.
    3. Place hallway/corridor junction nodes along walkable corridors with "isHallway": true and "type": "hallway".
    4. Connect adjacent hallway nodes and link every room/stair node to its nearest walkable corridor node in "edges" so the floor forms ONE connected graph.
    5. Estimate "pixelsPerMeter" (default 20 if scale is unknown).
  `;

  const responseData = await callGeminiVision(GEMINI_VISION_API_KEY.trim(), prompt, cleanBase64, onProgress);
  const textContent = responseData?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!textContent) {
    throw new Error("Empty structured response from Gemini Vision API.");
  }
  const parsed = JSON.parse(textContent);
  return sanitizeVisionGraph(parsed, floor);
};
