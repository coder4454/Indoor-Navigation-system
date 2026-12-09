// ============================================================================
// INDOOR VISION & MULTI-FLOOR NAVIGATION SYSTEM (INTEGRATED PROTOTYPES 1 & 2)
// ============================================================================

const canvas = document.getElementById('mapCanvas');
const ctx = canvas.getContext('2d');
const SHARED_STORAGE_KEY = 'indoorVisionBuildings_v2';
const LEGACY_STORAGE_KEY = 'indoorNavMapData';

const floorImageCache = {};

let state = {
    role: 'owner', // 'owner' | 'user'
    builderTool: 'addNode', // 'addNode' | 'connectNodes' | 'linkStairs' | 'flagNode' | 'deleteNode'
    userCanvasAction: 'navigate', // 'navigate' | 'selfMapAdd' | 'selfMapConnect'
    multiPointMode: false,
    activeFloorId: 'floor_1',
    selectedNodeForEdge: null,
    selectedStairSource: null,
    pendingCoords: null,
    animationOffset: 0,
    flaggedNodes: new Map(), // nodeId -> 'closed' | 'construction' | 'crowded'
    activePath: [],
    targetStops: [''],
    building: {
        id: 'bldg_default',
        name: 'Tech Innovation Center',
        floors: [
            {
                id: 'floor_1',
                name: 'Ground Floor',
                pixelsPerMeter: 20,
                imageDataUrl: null,
                nodes: [],
                edges: []
            }
        ],
        interFloorLinks: []
    }
};

// ============================================================================
// 1. MULTI-FLOOR DIJKSTRA & MULTI-STOP SHORTEST TOUR ENGINE
// ============================================================================
function getNodeFlagMultiplier(nodeId) {
    const flag = state.flaggedNodes.get(nodeId);
    if (!flag) return 1;
    if (flag === 'closed' || flag === 'construction') return Infinity;
    if (flag === 'crowded') return 2.2;
    return 1;
}

function isNodeBlocked(nodeId) {
    const flag = state.flaggedNodes.get(nodeId);
    return flag === 'closed' || flag === 'construction';
}

function buildGlobalGraph() {
    const nodesMap = new Map();
    const adjacency = new Map();

    state.building.floors.forEach(floor => {
        floor.nodes.forEach(node => {
            nodesMap.set(node.id, { ...node, floorName: floor.name });
            adjacency.set(node.id, []);
        });

        floor.edges.forEach(edge => {
            if (isNodeBlocked(edge.from) || isNodeBlocked(edge.to)) return;
            const n1 = floor.nodes.find(n => n.id === edge.from);
            const n2 = floor.nodes.find(n => n.id === edge.to);
            if (n1 && n2) {
                const baseDist = Math.hypot(n2.x - n1.x, n2.y - n1.y) / (floor.pixelsPerMeter || 20);
                const penA = getNodeFlagMultiplier(n1.id);
                const penB = getNodeFlagMultiplier(n2.id);
                if (!Number.isFinite(penA) || !Number.isFinite(penB)) return;
                const weight = baseDist * Math.max(penA, penB);
                adjacency.get(n1.id).push({ to: n2.id, weight, type: 'walk' });
                adjacency.get(n2.id).push({ to: n1.id, weight, type: 'walk' });
            }
        });
    });

    state.building.interFloorLinks.forEach(link => {
        if (isNodeBlocked(link.fromNodeId) || isNodeBlocked(link.toNodeId)) return;
        if (adjacency.has(link.fromNodeId) && adjacency.has(link.toNodeId)) {
            const penA = getNodeFlagMultiplier(link.fromNodeId);
            const penB = getNodeFlagMultiplier(link.toNodeId);
            if (!Number.isFinite(penA) || !Number.isFinite(penB)) return;
            const w = (Number(link.weightMeters) || 12) * Math.max(penA, penB);
            adjacency.get(link.fromNodeId).push({ to: link.toNodeId, weight: w, type: 'stairs' });
            adjacency.get(link.toNodeId).push({ to: link.fromNodeId, weight: w, type: 'stairs' });
        }
    });

    return { nodesMap, adjacency };
}

function runPairwiseDijkstra(startId, endId, graph) {
    if (isNodeBlocked(startId) || isNodeBlocked(endId)) return null;
    if (!graph.nodesMap.has(startId) || !graph.nodesMap.has(endId)) return null;

    const dist = new Map();
    const prev = new Map();
    const unvisited = new Set();

    graph.nodesMap.forEach((_, id) => {
        dist.set(id, Infinity);
        prev.set(id, null);
        unvisited.add(id);
    });

    dist.set(startId, 0);

    while (unvisited.size > 0) {
        let u = null;
        let minD = Infinity;
        for (const id of unvisited) {
            const d = dist.get(id);
            if (d < minD) {
                minD = d;
                u = id;
            }
        }

        if (u === null || u === endId || !Number.isFinite(minD)) break;
        unvisited.delete(u);

        for (const edge of graph.adjacency.get(u)) {
            if (!unvisited.has(edge.to)) continue;
            const alt = dist.get(u) + edge.weight;
            if (alt < dist.get(edge.to)) {
                dist.set(edge.to, alt);
                prev.set(edge.to, u);
            }
        }
    }

    const path = [];
    let curr = endId;
    while (curr !== null) {
        path.unshift(curr);
        curr = prev.get(curr);
    }

    if (path[0] !== startId) return null;
    return { path, distance: dist.get(endId) };
}

function computeMultiTargetRoute(startId, targetIds) {
    const uniqueTargets = [...new Set(targetIds.filter(id => id && id !== startId))];
    if (uniqueTargets.length === 0) return null;

    const graph = buildGlobalGraph();
    const keyPoints = [startId, ...uniqueTargets];
    const pairCache = new Map();

    for (let i = 0; i < keyPoints.length; i++) {
        for (let j = 0; j < keyPoints.length; j++) {
            if (i === j) continue;
            const res = runPairwiseDijkstra(keyPoints[i], keyPoints[j], graph);
            if (res) pairCache.set(`${keyPoints[i]}->${keyPoints[j]}`, res);
        }
    }

    let bestOrder = null;
    let bestDistance = Infinity;

    function permute(arr, current = []) {
        if (arr.length === 0) {
            let total = 0;
            let prevNode = startId;
            for (const nextNode of current) {
                const seg = pairCache.get(`${prevNode}->${nextNode}`);
                if (!seg) return;
                total += seg.distance;
                prevNode = nextNode;
            }
            if (total < bestDistance) {
                bestDistance = total;
                bestOrder = current;
            }
            return;
        }
        for (let i = 0; i < arr.length; i++) {
            const next = arr[i];
            const rest = arr.slice(0, i).concat(arr.slice(i + 1));
            permute(rest, current.concat(next));
        }
    }

    if (uniqueTargets.length <= 7) {
        permute(uniqueTargets);
    } else {
        let remaining = [...uniqueTargets];
        let curr = startId;
        let order = [];
        let total = 0;
        while (remaining.length > 0) {
            let bestNext = null;
            let bestSeg = null;
            for (const cand of remaining) {
                const seg = pairCache.get(`${curr}->${cand}`);
                if (seg && (!bestSeg || seg.distance < bestSeg.distance)) {
                    bestSeg = seg;
                    bestNext = cand;
                }
            }
            if (!bestNext) return null;
            total += bestSeg.distance;
            order.push(bestNext);
            curr = bestNext;
            remaining = remaining.filter(x => x !== bestNext);
        }
        bestOrder = order;
        bestDistance = total;
    }

    if (!bestOrder) return null;

    let fullPath = [startId];
    let curr = startId;
    for (const stop of bestOrder) {
        const seg = pairCache.get(`${curr}->${stop}`);
        fullPath = fullPath.concat(seg.path.slice(1));
        curr = stop;
    }

    return {
        fullPath,
        totalDistance: bestDistance,
        orderedStops: bestOrder,
        nodesMap: graph.nodesMap
    };
}

// ============================================================================
// 2. COMPUTER VISION PIPELINES (GEMINI API + PIXEL GRID CV + SELF-MAPPER)
// ============================================================================
async function triggerAutoVisionMapping(floor, imageDataUrl) {
    if (!imageDataUrl && floor.imageDataUrl) {
        imageDataUrl = floor.imageDataUrl;
    }

    if (imageDataUrl && window.geminiVisionMapFloor) {
        try {
            const mapped = await window.geminiVisionMapFloor(imageDataUrl, floor, (msg) => setStatus(msg));
            floor.pixelsPerMeter = mapped.pixelsPerMeter;
            floor.nodes = mapped.nodes;
            floor.edges = mapped.edges;
            state.activePath = [];
            autoPublishCurrentBuilding('Auto-saved AI Vision map to User Area');
            refreshCurrentRoleUI();
            setStatus(`AI Vision mapped ${floor.nodes.length} points & ${floor.edges.length} paths on ${floor.name}. Ready in User Area!`);
            return;
        } catch (err) {
            console.warn('Gemini Vision fallback to Pixel CV:', err);
            setStatus(`AI Vision fallback (${err.message}). Running Pixel CV scanner...`);
        }
    }

    runPixelComputerVisionScan(floor);
    autoPublishCurrentBuilding('Auto-saved Pixel CV map to User Area');
    refreshCurrentRoleUI();
    setStatus(`Pixel CV mapped ${floor.nodes.length} points & ${floor.edges.length} paths on ${floor.name}.`);
}

function runPixelComputerVisionScan(floor) {
    const offCanvas = document.createElement('canvas');
    offCanvas.width = canvas.width;
    offCanvas.height = canvas.height;
    const offCtx = offCanvas.getContext('2d');

    const img = floorImageCache[floor.id];
    if (!img) {
        generateSelfMappedLayout(floor);
        return;
    }

    offCtx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const imgData = offCtx.getImageData(0, 0, canvas.width, canvas.height).data;

    const gridStep = 65;
    const detected = [];

    function isWalkablePixel(x, y) {
        const clampedX = Math.max(0, Math.min(canvas.width - 1, x));
        const clampedY = Math.max(0, Math.min(canvas.height - 1, y));
        const idx = (clampedY * canvas.width + clampedX) * 4;
        const brightness = (imgData[idx] + imgData[idx + 1] + imgData[idx + 2]) / 3;
        return brightness > 155;
    }

    let roomIdx = 1;
    let hallIdx = 1;

    for (let y = 80; y <= canvas.height - 80; y += gridStep) {
        for (let x = 80; x <= canvas.width - 80; x += gridStep) {
            if (!isWalkablePixel(x, y)) continue;
            const openDirs = [
                isWalkablePixel(x, y - 24),
                isWalkablePixel(x, y + 24),
                isWalkablePixel(x - 24, y),
                isWalkablePixel(x + 24, y)
            ].filter(Boolean).length;

            if (openDirs >= 2) {
                const makeRoom = detected.length % 3 === 1;
                detected.push({
                    id: `${floor.id}_cv_${Date.now()}_${detected.length}`,
                    floorId: floor.id,
                    name: makeRoom ? `${floor.name} Zone ${roomIdx++}` : `Hall Node ${hallIdx++}`,
                    x,
                    y,
                    type: makeRoom ? 'room' : 'hallway'
                });
            }
        }
    }

    if (detected.length < 3) {
        generateSelfMappedLayout(floor);
        return;
    }

    detected[0].type = 'stairs';
    detected[0].name = `${floor.name} Stairs`;

    floor.nodes = detected;
    floor.edges = [];

    for (let i = 0; i < floor.nodes.length; i++) {
        for (let j = i + 1; j < floor.nodes.length; j++) {
            const a = floor.nodes[i];
            const b = floor.nodes[j];
            const dist = Math.hypot(b.x - a.x, b.y - a.y);
            if (dist <= gridStep * 1.65) {
                floor.edges.push({ from: a.id, to: b.id });
            }
        }
    }
}

function generateSelfMappedLayout(floor) {
    const tag = floor.name.replace(/\s+/g, '_').toLowerCase();
    floor.nodes = [
        { id: `${tag}_s1`, floorId: floor.id, name: `${floor.name} Stairs`, x: 450, y: 310, type: 'stairs' },
        { id: `${tag}_h1`, floorId: floor.id, name: `${floor.name} West Hall`, x: 260, y: 310, type: 'hallway' },
        { id: `${tag}_h2`, floorId: floor.id, name: `${floor.name} East Hall`, x: 640, y: 310, type: 'hallway' },
        { id: `${tag}_r1`, floorId: floor.id, name: `${floor.name} Entrance / Lobby`, x: 140, y: 490, type: 'room' },
        { id: `${tag}_r2`, floorId: floor.id, name: `${floor.name} Lab A`, x: 260, y: 140, type: 'room' },
        { id: `${tag}_r3`, floorId: floor.id, name: `${floor.name} Room B`, x: 640, y: 140, type: 'room' },
        { id: `${tag}_r4`, floorId: floor.id, name: `${floor.name} Lounge`, x: 750, y: 490, type: 'room' }
    ];
    floor.edges = [
        { from: `${tag}_r1`, to: `${tag}_h1` },
        { from: `${tag}_h1`, to: `${tag}_s1` },
        { from: `${tag}_s1`, to: `${tag}_h2` },
        { from: `${tag}_h1`, to: `${tag}_r2` },
        { from: `${tag}_h2`, to: `${tag}_r3` },
        { from: `${tag}_h2`, to: `${tag}_r4` },
        { from: `${tag}_r2`, to: `${tag}_r3` }
    ];
}

// ============================================================================
// 3. UNIFIED STORAGE MANAGEMENT (SHARED BETWEEN OWNER & USER PORTALS)
// ============================================================================
function createDefaultMultiFloorBuilding() {
    return {
        id: 'bldg_demo_multifloor',
        name: 'DevHaven Tech Park (2 Floors)',
        updatedAt: Date.now(),
        floors: [
            {
                id: 'f_ground',
                name: 'Ground Floor',
                pixelsPerMeter: 20,
                imageDataUrl: null,
                nodes: [
                    { id: 'g_ent', floorId: 'f_ground', name: 'Main Entrance', x: 130, y: 500, type: 'room' },
                    { id: 'g_rec', floorId: 'f_ground', name: 'Reception Desk', x: 280, y: 500, type: 'room' },
                    { id: 'g_hw1', floorId: 'f_ground', name: 'West Corridor', x: 280, y: 320, type: 'hallway' },
                    { id: 'g_str', floorId: 'f_ground', name: 'Central Stairs (G)', x: 450, y: 320, type: 'stairs' },
                    { id: 'g_hw2', floorId: 'f_ground', name: 'East Corridor', x: 620, y: 320, type: 'hallway' },
                    { id: 'g_caf', floorId: 'f_ground', name: 'Cafeteria', x: 750, y: 480, type: 'room' },
                    { id: 'g_aud', floorId: 'f_ground', name: 'Auditorium', x: 280, y: 140, type: 'room' },
                    { id: 'g_sec', floorId: 'f_ground', name: 'Security Office', x: 620, y: 140, type: 'room' }
                ],
                edges: [
                    { from: 'g_ent', to: 'g_rec' },
                    { from: 'g_rec', to: 'g_hw1' },
                    { from: 'g_hw1', to: 'g_str' },
                    { from: 'g_str', to: 'g_hw2' },
                    { from: 'g_hw2', to: 'g_caf' },
                    { from: 'g_hw1', to: 'g_aud' },
                    { from: 'g_hw2', to: 'g_sec' },
                    { from: 'g_aud', to: 'g_sec' }
                ]
            },
            {
                id: 'f_first',
                name: 'First Floor',
                pixelsPerMeter: 20,
                imageDataUrl: null,
                nodes: [
                    { id: 'f1_str', floorId: 'f_first', name: 'Central Stairs (1F)', x: 450, y: 320, type: 'stairs' },
                    { id: 'f1_hw1', floorId: 'f_first', name: '1F West Hall', x: 280, y: 320, type: 'hallway' },
                    { id: 'f1_hw2', floorId: 'f_first', name: '1F East Hall', x: 620, y: 320, type: 'hallway' },
                    { id: 'f1_ai', floorId: 'f_first', name: 'AI & Robotics Lab', x: 220, y: 150, type: 'room' },
                    { id: 'f1_srv', floorId: 'f_first', name: 'Cloud Server Room', x: 680, y: 150, type: 'room' },
                    { id: 'f1_lib', floorId: 'f_first', name: 'Digital Library', x: 220, y: 490, type: 'room' },
                    { id: 'f1_brd', floorId: 'f_first', name: 'Executive Boardroom', x: 680, y: 490, type: 'room' }
                ],
                edges: [
                    { from: 'f1_str', to: 'f1_hw1' },
                    { from: 'f1_str', to: 'f1_hw2' },
                    { from: 'f1_hw1', to: 'f1_ai' },
                    { from: 'f1_hw1', to: 'f1_lib' },
                    { from: 'f1_hw2', to: 'f1_srv' },
                    { from: 'f1_hw2', to: 'f1_brd' },
                    { from: 'f1_ai', to: 'f1_srv' }
                ]
            }
        ],
        interFloorLinks: [
            {
                fromNodeId: 'g_str',
                fromFloorId: 'f_ground',
                toNodeId: 'f1_str',
                toFloorId: 'f_first',
                weightMeters: 12
            }
        ]
    };
}

function migrateLegacyStorageIfNeeded() {
    const existing = getAllSavedBuildings();
    if (existing.length > 0) return existing;

    const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacyRaw) {
        try {
            const legacy = JSON.parse(legacyRaw);
            if (Array.isArray(legacy.nodes) && legacy.nodes.length > 0) {
                const converted = {
                    id: 'bldg_imported_p1',
                    name: 'Imported Prototype 1 Map',
                    updatedAt: Date.now(),
                    floors: [
                        {
                            id: 'floor_1',
                            name: 'Ground Floor',
                            pixelsPerMeter: legacy.pixelsPerMeter || 20,
                            imageDataUrl: null,
                            nodes: legacy.nodes.map(n => ({
                                id: n.id,
                                floorId: 'floor_1',
                                name: n.name,
                                x: n.x,
                                y: n.y,
                                type: n.isHallway ? 'hallway' : 'room'
                            })),
                            edges: legacy.edges || []
                        }
                    ],
                    interFloorLinks: []
                };
                saveBuildingToStorage(converted);
                return [converted];
            }
        } catch (_) {}
    }

    const demo = createDefaultMultiFloorBuilding();
    saveBuildingToStorage(demo);
    return [demo];
}

function getAllSavedBuildings() {
    try {
        const raw = localStorage.getItem(SHARED_STORAGE_KEY);
        const list = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? list : [];
    } catch (_) {
        return [];
    }
}

function saveBuildingToStorage(bldg) {
    const toStore = JSON.parse(JSON.stringify(bldg));
    toStore.updatedAt = Date.now();
    const list = getAllSavedBuildings();
    const idx = list.findIndex(b => b.id === toStore.id);
    try {
        if (idx >= 0) list[idx] = toStore;
        else list.unshift(toStore);
        localStorage.setItem(SHARED_STORAGE_KEY, JSON.stringify(list));
        return true;
    } catch (_) {
        toStore.floors.forEach(f => { f.imageDataUrl = null; });
        if (idx >= 0) list[idx] = toStore;
        else list.unshift(toStore);
        localStorage.setItem(SHARED_STORAGE_KEY, JSON.stringify(list));
        return false;
    }
}

function autoPublishCurrentBuilding() {
    saveBuildingToStorage(state.building);
}

function hydrateFloorImages(bldg) {
    bldg.floors.forEach(floor => {
        if (floor.imageDataUrl && !floorImageCache[floor.id]) {
            const img = new Image();
            img.onload = () => { floorImageCache[floor.id] = img; };
            img.src = floor.imageDataUrl;
        }
    });
}

// ============================================================================
// 4. UI SYNCHRONIZATION & RENDERING
// ============================================================================
function getActiveFloor() {
    return state.building.floors.find(f => f.id === state.activeFloorId) || state.building.floors[0];
}

function renderFloorTabs() {
    const container = document.getElementById('floorTabs');
    container.innerHTML = '';

    state.building.floors.forEach(floor => {
        const btn = document.createElement('button');
        btn.className = 'floor-tab' + (floor.id === state.activeFloorId ? ' active' : '');
        const hasRouteOnFloor = state.activePath.some(nid => floor.nodes.some(n => n.id === nid));
        btn.textContent = hasRouteOnFloor ? `● ${floor.name}` : floor.name;
        btn.onclick = () => {
            state.activeFloorId = floor.id;
            state.selectedNodeForEdge = null;
            syncOwnerInputs();
            renderFloorTabs();
        };
        container.appendChild(btn);
    });

    document.getElementById('btnAddFloor').style.display = state.role === 'owner' ? 'inline-block' : 'none';
}

function syncOwnerInputs() {
    const floor = getActiveFloor();
    document.getElementById('buildingNameInput').value = state.building.name;
    document.getElementById('currentFloorName').value = floor.name;
    document.getElementById('scaleInput').value = floor.pixelsPerMeter || 20;
}

function populateUserSelectors() {
    const bldgSelect = document.getElementById('savedBuildingSelect');
    const savedList = migrateLegacyStorageIfNeeded();
    bldgSelect.innerHTML = savedList.map(b =>
        `<option value="${b.id}" ${b.id === state.building.id ? 'selected' : ''}>${b.name} (${b.floors.length} Floor${b.floors.length > 1 ? 's' : ''})</option>`
    ).join('');

    const allNavigable = [];
    const allBlockable = [];
    state.building.floors.forEach(floor => {
        floor.nodes.forEach(node => {
            const label = `[${floor.name}] ${node.name}`;
            allBlockable.push({ id: node.id, label });
            if (node.type !== 'hallway') {
                allNavigable.push({ id: node.id, label });
            }
        });
    });

    const startSelect = document.getElementById('startNode');
    const prevStart = startSelect.value;
    startSelect.innerHTML = '<option value="">-- Select Starting Point --</option>' +
        allNavigable.map(item => `<option value="${item.id}">${item.label}</option>`).join('');
    if (allNavigable.some(i => i.id === prevStart)) startSelect.value = prevStart;

    const targetsContainer = document.getElementById('targetsContainer');
    targetsContainer.innerHTML = '';
    if (state.targetStops.length === 0) state.targetStops = [''];

    state.targetStops.forEach((selectedId, idx) => {
        const row = document.createElement('div');
        row.className = 'target-row';

        const sel = document.createElement('select');
        sel.innerHTML = `<option value="">-- Destination Stop #${idx + 1} --</option>` +
            allNavigable.map(item => `<option value="${item.id}" ${item.id === selectedId ? 'selected' : ''}>${item.label}</option>`).join('');
        sel.onchange = (e) => { state.targetStops[idx] = e.target.value; };
        row.appendChild(sel);

        if (state.targetStops.length > 1) {
            const delBtn = document.createElement('button');
            delBtn.className = 'remove-target-btn';
            delBtn.textContent = '×';
            delBtn.onclick = () => {
                state.targetStops.splice(idx, 1);
                populateUserSelectors();
            };
            row.appendChild(delBtn);
        }
        targetsContainer.appendChild(row);
    });

    const closureSelect = document.getElementById('closureNodeSelect');
    closureSelect.innerHTML = '<option value="">-- Select Point to Flag / Unflag --</option>' +
        allBlockable.map(item => `<option value="${item.id}">${item.label}</option>`).join('');

    renderFlaggedTags();
}

function renderFlaggedTags() {
    const container = document.getElementById('closedNodesList');
    container.innerHTML = '';
    state.flaggedNodes.forEach((reason, id) => {
        let foundName = id;
        state.building.floors.forEach(f => {
            const n = f.nodes.find(node => node.id === id);
            if (n) foundName = `${f.name}: ${n.name}`;
        });
        const tag = document.createElement('span');
        tag.className = 'closed-tag';
        tag.innerHTML = `🚧 ${foundName} (${reason}) <strong>×</strong>`;
        tag.title = 'Click to clear flag';
        tag.onclick = () => {
            state.flaggedNodes.delete(id);
            renderFlaggedTags();
            if (state.activePath.length > 0) document.getElementById('btnFindPath').click();
        };
        container.appendChild(tag);
    });
}

function refreshCurrentRoleUI() {
    renderFloorTabs();
    if (state.role === 'owner') syncOwnerInputs();
    else populateUserSelectors();
}

// ============================================================================
// 5. CANVAS DRAWING LOOP
// ============================================================================
function drawBlueprintBackground(floor) {
    const img = floorImageCache[floor.id];
    if (img) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        ctx.fillStyle = 'rgba(9, 14, 26, 0.32)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        return;
    }

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = 'rgba(51, 65, 85, 0.35)';
    ctx.lineWidth = 1;
    for (let x = 0; x < canvas.width; x += 30) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
    }
    for (let y = 0; y < canvas.height; y += 30) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
    }

    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 3;
    ctx.strokeRect(65, 55, 770, 490);
}

function renderCanvas() {
    const floor = getActiveFloor();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawBlueprintBackground(floor);

    ctx.fillStyle = 'rgba(148, 163, 184, 0.25)';
    ctx.font = '700 18px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`${state.building.name.toUpperCase()} — ${floor.name.toUpperCase()}`, 80, 85);

    floor.edges.forEach(edge => {
        const n1 = floor.nodes.find(n => n.id === edge.from);
        const n2 = floor.nodes.find(n => n.id === edge.to);
        if (!n1 || !n2) return;

        const blocked = isNodeBlocked(n1.id) || isNodeBlocked(n2.id);

        ctx.beginPath();
        ctx.moveTo(n1.x, n1.y);
        ctx.lineTo(n2.x, n2.y);
        ctx.strokeStyle = blocked
            ? 'rgba(239, 68, 68, 0.45)'
            : (state.role === 'owner' ? 'rgba(148, 163, 184, 0.72)' : 'rgba(148, 163, 184, 0.32)');
        ctx.lineWidth = state.role === 'owner' ? 3 : 2;
        ctx.setLineDash([6, 6]);
        ctx.stroke();
        ctx.setLineDash([]);

        if (state.role === 'owner') {
            const mx = (n1.x + n2.x) / 2;
            const my = (n1.y + n2.y) / 2;
            const dist = (Math.hypot(n2.x - n1.x, n2.y - n1.y) / (floor.pixelsPerMeter || 20)).toFixed(1);
            ctx.fillStyle = '#090e1a';
            ctx.fillRect(mx - 18, my - 9, 36, 17);
            ctx.fillStyle = '#94a3b8';
            ctx.font = '10px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(`${dist}m`, mx, my + 3);
        }
    });

    for (let i = 0; i < state.activePath.length - 1; i++) {
        const n1 = floor.nodes.find(n => n.id === state.activePath[i]);
        const n2 = floor.nodes.find(n => n.id === state.activePath[i + 1]);
        if (n1 && n2) {
            ctx.beginPath();
            ctx.moveTo(n1.x, n1.y);
            ctx.lineTo(n2.x, n2.y);
            ctx.strokeStyle = '#10b981';
            ctx.lineWidth = 6;
            ctx.lineCap = 'round';
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(n1.x, n1.y);
            ctx.lineTo(n2.x, n2.y);
            ctx.strokeStyle = '#a7f3d0';
            ctx.lineWidth = 2;
            ctx.setLineDash([10, 10]);
            ctx.lineDashOffset = -state.animationOffset;
            ctx.stroke();
            ctx.setLineDash([]);
        }
    }

    floor.nodes.forEach(node => {
        const isInPath = state.activePath.includes(node.id);
        const flag = state.flaggedNodes.get(node.id);
        const isSelfMapping = state.role === 'user' && state.userCanvasAction !== 'navigate';

        if (state.role === 'user' && node.type === 'hallway' && !isInPath && !flag && !isSelfMapping) {
            return;
        }

        const isStart = state.activePath[0] === node.id;
        const isTarget = state.targetStops.includes(node.id) && state.activePath.length > 1;
        const isSelected = state.selectedNodeForEdge === node.id;

        ctx.beginPath();
        const radius = node.type === 'hallway' ? 5 : 9;
        ctx.arc(node.x, node.y, radius, 0, Math.PI * 2);

        if (flag === 'closed' || flag === 'construction') ctx.fillStyle = '#ef4444';
        else if (flag === 'crowded') ctx.fillStyle = '#f97316';
        else if (isStart) ctx.fillStyle = '#3b82f6';
        else if (isTarget) ctx.fillStyle = '#f59e0b';
        else if (isSelected) ctx.fillStyle = '#a855f7';
        else if (node.type === 'stairs') ctx.fillStyle = '#06b6d4';
        else if (isInPath) ctx.fillStyle = '#10b981';
        else if (node.type === 'hallway') ctx.fillStyle = '#64748b';
        else ctx.fillStyle = '#f8fafc';

        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#090e1a';
        ctx.stroke();

        if (node.type !== 'hallway' || state.role === 'owner' || flag || isSelfMapping) {
            const prefix = flag ? '🚧 ' : (node.type === 'stairs' ? '🪜 ' : '');
            const label = prefix + node.name;
            ctx.font = node.type === 'hallway' ? '10px sans-serif' : '600 12px sans-serif';
            const tw = ctx.measureText(label).width;
            ctx.fillStyle = flag ? 'rgba(127, 29, 29, 0.9)' : 'rgba(9, 14, 26, 0.85)';
            ctx.fillRect(node.x - tw / 2 - 5, node.y - 27, tw + 10, 18);

            ctx.fillStyle = flag ? '#fca5a5' : (isStart ? '#60a5fa' : (isTarget ? '#fbbf24' : '#f8fafc'));
            ctx.textAlign = 'center';
            ctx.fillText(label, node.x, node.y - 14);
        }
    });

    state.animationOffset = (state.animationOffset + 0.5) % 20;
    requestAnimationFrame(renderCanvas);
}

// ============================================================================
// 6. PORTAL SWITCHING & EVENT HANDLERS
// ============================================================================
function enterRole(role) {
    state.role = role;
    state.selectedNodeForEdge = null;
    document.getElementById('landingScreen').classList.add('hidden');
    document.getElementById('appShell').classList.remove('hidden');

    const badge = document.getElementById('roleBadge');
    const quickSwitch = document.getElementById('btnQuickSwitchRole');

    if (role === 'owner') {
        badge.textContent = 'Owner Studio';
        quickSwitch.textContent = 'Switch to User';
        document.getElementById('ownerPanel').classList.remove('hidden');
        document.getElementById('userPanel').classList.add('hidden');
        syncOwnerInputs();
        setStatus('Owner Studio: Upload floor plans, run AI Vision / Pixel CV, self-map points, or link stairs.');
    } else {
        badge.textContent = 'User Navigator';
        quickSwitch.textContent = 'Switch to Owner';
        state.userCanvasAction = 'navigate';
        document.getElementById('userPanel').classList.remove('hidden');
        document.getElementById('ownerPanel').classList.add('hidden');
        populateUserSelectors();
        setStatus('User Navigator: Pick a stored building, flag obstacles, plan multi-stops, or self-map/upload.');
    }
    renderFloorTabs();
}

document.getElementById('chooseOwnerPortal').onclick = () => enterRole('owner');
document.getElementById('chooseUserPortal').onclick = () => enterRole('user');
document.getElementById('btnBackHome').onclick = () => {
    document.getElementById('appShell').classList.add('hidden');
    document.getElementById('landingScreen').classList.remove('hidden');
};
document.getElementById('btnQuickSwitchRole').onclick = () => {
    enterRole(state.role === 'owner' ? 'user' : 'owner');
};

document.getElementById('btnAddFloor').onclick = () => {
    const floorNum = state.building.floors.length + 1;
    const newId = 'floor_' + Date.now();
    state.building.floors.push({
        id: newId,
        name: `Floor ${floorNum}`,
        pixelsPerMeter: 20,
        imageDataUrl: null,
        nodes: [],
        edges: []
    });
    state.activeFloorId = newId;
    syncOwnerInputs();
    renderFloorTabs();
    setStatus(`Added Floor ${floorNum}. Upload a floor plan, run CV auto-map, or self-map points.`);
};

document.getElementById('buildingNameInput').oninput = (e) => {
    state.building.name = e.target.value || 'Untitled Building';
};

document.getElementById('currentFloorName').oninput = (e) => {
    const floor = getActiveFloor();
    floor.name = e.target.value || 'Unnamed Floor';
    floor.nodes.forEach(n => { n.floorId = floor.id; });
    renderFloorTabs();
};

document.getElementById('scaleInput').onchange = (e) => {
    getActiveFloor().pixelsPerMeter = Math.max(1, Number(e.target.value) || 20);
};

document.getElementById('mapUpload').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const floor = getActiveFloor();
    const reader = new FileReader();
    reader.onload = (ev) => {
        const img = new Image();
        img.onload = async () => {
            floorImageCache[floor.id] = img;
            floor.imageDataUrl = ev.target.result;
            await triggerAutoVisionMapping(floor, ev.target.result);
        };
        img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
};

document.getElementById('btnRunGeminiScan').onclick = async () => {
    const floor = getActiveFloor();
    await triggerAutoVisionMapping(floor, floor.imageDataUrl);
};

document.getElementById('btnRunLocalCVScan').onclick = () => {
    const floor = getActiveFloor();
    runPixelComputerVisionScan(floor);
    autoPublishCurrentBuilding();
    refreshCurrentRoleUI();
    setStatus(`Pixel CV mapped ${floor.nodes.length} points on ${floor.name} and synced to storage.`);
};

document.getElementById('btnSelfMapFloor').onclick = () => {
    const floor = getActiveFloor();
    generateSelfMappedLayout(floor);
    autoPublishCurrentBuilding();
    refreshCurrentRoleUI();
    setStatus(`Generated self-map starter graph for ${floor.name}. Click points or add more nodes!`);
};

document.getElementById('multiPointModeCheck').onchange = (e) => {
    state.multiPointMode = e.target.checked;
    setStatus(state.multiPointMode
        ? 'Multi-Point Batch Mode ON: Click anywhere on canvas to add points rapidly.'
        : 'Multi-Point Batch Mode OFF.');
};

document.getElementById('btnSaveBuildingStorage').onclick = () => {
    const fullSaved = saveBuildingToStorage(state.building);
    populateUserSelectors();
    setStatus(fullSaved
        ? `Saved & published "${state.building.name}" to Local Storage — immediately available in User Area!`
        : `Saved "${state.building.name}" graph to Local Storage (large image compressed/omitted due to browser quota).`
    );
};

document.getElementById('btnTestInUserMode').onclick = () => {
    saveBuildingToStorage(state.building);
    enterRole('user');
};

document.getElementById('btnLoadMultiFloorDemo').onclick = () => {
    state.building = createDefaultMultiFloorBuilding();
    hydrateFloorImages(state.building);
    state.activeFloorId = state.building.floors[0].id;
    state.activePath = [];
    state.flaggedNodes.clear();
    saveBuildingToStorage(state.building);
    refreshCurrentRoleUI();
    setStatus('Loaded 2-Floor Tech Park demo & saved to Local Storage.');
};

document.getElementById('btnClearFloor').onclick = () => {
    const floor = getActiveFloor();
    floor.nodes = [];
    floor.edges = [];
    floor.imageDataUrl = null;
    delete floorImageCache[floor.id];
    state.activePath = [];
    autoPublishCurrentBuilding();
    refreshCurrentRoleUI();
    setStatus(`Cleared ${floor.name}.`);
};

document.getElementById('btnExportJSON').onclick = () => {
    const blob = new Blob([JSON.stringify(state.building, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.building.name.replace(/\s+/g, '_') || 'floor_map'}.json`;
    a.click();
};

document.getElementById('importJSON').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
        try {
            const parsed = JSON.parse(ev.target.result);
            if (Array.isArray(parsed.floors) && parsed.floors.length > 0) {
                parsed.id = parsed.id || ('bldg_' + Date.now());
                state.building = parsed;
            } else if (Array.isArray(parsed.nodes)) {
                state.building = {
                    id: 'bldg_' + Date.now(),
                    name: file.name.replace(/\.json$/i, ''),
                    floors: [{
                        id: 'floor_1',
                        name: 'Ground Floor',
                        pixelsPerMeter: parsed.pixelsPerMeter || 20,
                        imageDataUrl: null,
                        nodes: parsed.nodes.map(n => ({
                            id: n.id,
                            floorId: 'floor_1',
                            name: n.name,
                            x: n.x,
                            y: n.y,
                            type: n.type || (n.isHallway ? 'hallway' : 'room')
                        })),
                        edges: parsed.edges || []
                    }],
                    interFloorLinks: []
                };
            } else {
                setStatus('Unrecognized JSON map structure.');
                return;
            }
            hydrateFloorImages(state.building);
            state.activeFloorId = state.building.floors[0].id;
            state.activePath = [];
            saveBuildingToStorage(state.building);
            refreshCurrentRoleUI();
            setStatus(`Imported & saved "${state.building.name}" to Local Storage.`);
        } catch (_) {
            setStatus('Invalid JSON file.');
        }
    };
    reader.readAsText(file);
};

document.querySelectorAll('input[name="builderTool"]').forEach(radio => {
    radio.onchange = (e) => {
        state.builderTool = e.target.value;
        state.selectedNodeForEdge = null;
        const hints = {
            addNode: 'Click anywhere on the floor plan to place a Room, Hallway, or Stair point.',
            connectNodes: 'Click two points on the same floor to link them with a path.',
            linkStairs: 'Click a Stair/Lift point on this floor to connect it to another floor.',
            flagNode: 'Click any point on the map to flag/unflag it (closed / construction / crowded).',
            deleteNode: 'Click any point to remove it and its connected edges.'
        };
        document.getElementById('toolHint').textContent = hints[state.builderTool];
    };
});

// Canvas Quick Toolbar Buttons
document.getElementById('btnQuickAddPoint').onclick = () => {
    if (state.role === 'owner') {
        state.builderTool = 'addNode';
        const r = document.querySelector('input[name="builderTool"][value="addNode"]');
        if (r) r.checked = true;
    } else {
        state.userCanvasAction = state.userCanvasAction === 'selfMapAdd' ? 'navigate' : 'selfMapAdd';
    }
    setStatus(state.role === 'owner' || state.userCanvasAction === 'selfMapAdd'
        ? 'Click anywhere on the canvas to add a new point.'
        : 'Returned to User Navigation click mode.');
};

document.getElementById('btnQuickConnect').onclick = () => {
    state.selectedNodeForEdge = null;
    if (state.role === 'owner') {
        state.builderTool = 'connectNodes';
        const r = document.querySelector('input[name="builderTool"][value="connectNodes"]');
        if (r) r.checked = true;
    } else {
        state.userCanvasAction = state.userCanvasAction === 'selfMapConnect' ? 'navigate' : 'selfMapConnect';
    }
    setStatus('Click a first point, then a second point on this floor to connect them.');
};

function getNodeAt(x, y) {
    return getActiveFloor().nodes.find(n => Math.hypot(n.x - x, n.y - y) <= 14);
}

canvas.onmousemove = (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = Math.round(e.clientX - rect.left);
    const y = Math.round(e.clientY - rect.top);
    document.getElementById('coordText').textContent = `X: ${x}, Y: ${y}`;
};

function createPointAt(floor, x, y, name, type) {
    const newNode = {
        id: `${floor.id}_n_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        floorId: floor.id,
        name,
        x,
        y,
        type
    };
    floor.nodes.push(newNode);
    return newNode;
}

canvas.onclick = (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = Math.round(e.clientX - rect.left);
    const y = Math.round(e.clientY - rect.top);
    const clicked = getNodeAt(x, y);
    const floor = getActiveFloor();

    if (state.role === 'user') {
        if (state.userCanvasAction === 'selfMapAdd') {
            if (clicked) { setStatus('Too close to an existing point.'); return; }
            const pt = createPointAt(floor, x, y, `User Point ${floor.nodes.length + 1}`, 'room');
            autoPublishCurrentBuilding();
            populateUserSelectors();
            setStatus(`Self-mapped "${pt.name}" at (${x}, ${y}) and saved to storage.`);
            return;
        }
        if (state.userCanvasAction === 'selfMapConnect') {
            if (!clicked) { state.selectedNodeForEdge = null; return; }
            if (!state.selectedNodeForEdge) {
                state.selectedNodeForEdge = clicked.id;
                setStatus(`Selected "${clicked.name}". Click another point on ${floor.name} to link.`);
            } else if (state.selectedNodeForEdge !== clicked.id) {
                const exists = floor.edges.some(ed =>
                    (ed.from === state.selectedNodeForEdge && ed.to === clicked.id) ||
                    (ed.from === clicked.id && ed.to === state.selectedNodeForEdge)
                );
                if (!exists) {
                    floor.edges.push({ from: state.selectedNodeForEdge, to: clicked.id });
                    autoPublishCurrentBuilding();
                    setStatus(`Connected path to "${clicked.name}" and saved.`);
                }
                state.selectedNodeForEdge = null;
            }
            return;
        }

        if (clicked && clicked.type !== 'hallway') {
            const startSel = document.getElementById('startNode');
            if (!startSel.value) {
                startSel.value = clicked.id;
                setStatus(`Start set to: ${clicked.name}`);
            } else {
                const emptyIdx = state.targetStops.findIndex(v => !v);
                if (emptyIdx >= 0) state.targetStops[emptyIdx] = clicked.id;
                else state.targetStops.push(clicked.id);
                populateUserSelectors();
                setStatus(`Added destination stop: ${clicked.name}`);
            }
        }
        return;
    }

    // OWNER MODE ACTIONS
    if (state.builderTool === 'addNode') {
        if (clicked) { setStatus('Too close to an existing point.'); return; }
        if (state.multiPointMode) {
            const pt = createPointAt(floor, x, y, `Point ${floor.nodes.length + 1}`, 'room');
            autoPublishCurrentBuilding();
            setStatus(`Added "${pt.name}" (${x}, ${y}) in Multi-Point Batch Mode.`);
            return;
        }
        state.pendingCoords = { x, y };
        document.getElementById('nodeNameInput').value = '';
        document.getElementById('nodeModal').classList.remove('hidden');
        document.getElementById('nodeNameInput').focus();
    } else if (state.builderTool === 'connectNodes') {
        if (!clicked) { state.selectedNodeForEdge = null; return; }
        if (!state.selectedNodeForEdge) {
            state.selectedNodeForEdge = clicked.id;
            setStatus(`Selected "${clicked.name}". Click a second point to connect.`);
        } else if (state.selectedNodeForEdge !== clicked.id) {
            const exists = floor.edges.some(ed =>
                (ed.from === state.selectedNodeForEdge && ed.to === clicked.id) ||
                (ed.from === clicked.id && ed.to === state.selectedNodeForEdge)
            );
            if (!exists) {
                floor.edges.push({ from: state.selectedNodeForEdge, to: clicked.id });
                autoPublishCurrentBuilding();
                setStatus(`Connected to "${clicked.name}".`);
            }
            state.selectedNodeForEdge = null;
        }
    } else if (state.builderTool === 'linkStairs') {
        if (!clicked) { setStatus('Click a point first to link across floors.'); return; }
        if (state.building.floors.length < 2) {
            setStatus('Add at least 2 floors first using "+ Add Floor" in the top bar.');
            return;
        }
        state.selectedStairSource = clicked;
        document.getElementById('sourceStairLabel').textContent = `${floor.name} — ${clicked.name}`;

        const targetFloorSel = document.getElementById('targetFloorSelect');
        const otherFloors = state.building.floors.filter(f => f.id !== floor.id);
        targetFloorSel.innerHTML = otherFloors.map(f => `<option value="${f.id}">${f.name}</option>`).join('');
        populateTargetStairNodes();
        document.getElementById('stairModal').classList.remove('hidden');
    } else if (state.builderTool === 'flagNode') {
        if (clicked) {
            if (state.flaggedNodes.has(clicked.id)) {
                state.flaggedNodes.delete(clicked.id);
                setStatus(`Cleared flag on "${clicked.name}".`);
            } else {
                state.flaggedNodes.set(clicked.id, 'closed');
                setStatus(`Flagged "${clicked.name}" as closed.`);
            }
            renderFlaggedTags();
        }
    } else if (state.builderTool === 'deleteNode') {
        if (clicked) {
            floor.nodes = floor.nodes.filter(n => n.id !== clicked.id);
            floor.edges = floor.edges.filter(ed => ed.from !== clicked.id && ed.to !== clicked.id);
            state.building.interFloorLinks = state.building.interFloorLinks.filter(
                l => l.fromNodeId !== clicked.id && l.toNodeId !== clicked.id
            );
            state.flaggedNodes.delete(clicked.id);
            autoPublishCurrentBuilding();
            setStatus(`Deleted "${clicked.name}".`);
        }
    }
};

function populateTargetStairNodes() {
    const targetFloorId = document.getElementById('targetFloorSelect').value;
    const targetFloor = state.building.floors.find(f => f.id === targetFloorId);
    const sel = document.getElementById('targetStairNodeSelect');
    if (!targetFloor || targetFloor.nodes.length === 0) {
        sel.innerHTML = '<option value="">-- No points on target floor yet --</option>';
        return;
    }
    const sorted = [...targetFloor.nodes].sort((a, b) => (a.type === 'stairs' ? -1 : 1));
    sel.innerHTML = sorted.map(n => `<option value="${n.id}">${n.name} (${n.type})</option>`).join('');
}

document.getElementById('targetFloorSelect').onchange = populateTargetStairNodes;

document.getElementById('btnSaveStairLink').onclick = () => {
    const targetFloorId = document.getElementById('targetFloorSelect').value;
    const targetNodeId = document.getElementById('targetStairNodeSelect').value;
    const weightMeters = Number(document.getElementById('stairPenaltyInput').value) || 12;

    if (!targetFloorId || !targetNodeId || !state.selectedStairSource) return;

    state.building.interFloorLinks.push({
        fromNodeId: state.selectedStairSource.id,
        fromFloorId: state.activeFloorId,
        toNodeId: targetNodeId,
        toFloorId: targetFloorId,
        weightMeters
    });

    autoPublishCurrentBuilding();
    document.getElementById('stairModal').classList.add('hidden');
    setStatus('Linked stairs/lift across floors & synced to storage.');
};

document.getElementById('btnCancelStair').onclick = () => {
    document.getElementById('stairModal').classList.add('hidden');
};

document.getElementById('btnSaveNode').onclick = () => {
    const floor = getActiveFloor();
    const type = document.getElementById('nodeTypeSelect').value;
    const rawName = document.getElementById('nodeNameInput').value.trim();
    const name = rawName || `${type.toUpperCase()} ${floor.nodes.length + 1}`;

    createPointAt(floor, state.pendingCoords.x, state.pendingCoords.y, name, type);
    autoPublishCurrentBuilding();
    document.getElementById('nodeModal').classList.add('hidden');
    setStatus(`Added "${name}" on ${floor.name} and synced to storage.`);
};

document.getElementById('btnCancelNode').onclick = () => {
    document.getElementById('nodeModal').classList.add('hidden');
};

// ============================================================================
// 7. USER MODE CONTROLS
// ============================================================================
function loadStoredBuildingById(bldgId) {
    const saved = getAllSavedBuildings().find(b => b.id === bldgId);
    if (!saved) return;
    state.building = JSON.parse(JSON.stringify(saved));
    hydrateFloorImages(state.building);
    state.activeFloorId = state.building.floors[0].id;
    state.activePath = [];
    state.targetStops = [''];
    state.flaggedNodes.clear();
    document.getElementById('routeResult').classList.add('hidden');
    renderFloorTabs();
    populateUserSelectors();
    setStatus(`Loaded "${state.building.name}" from storage.`);
}

document.getElementById('savedBuildingSelect').onchange = (e) => {
    loadStoredBuildingById(e.target.value);
};

document.getElementById('btnRefreshMaps').onclick = () => {
    populateUserSelectors();
    setStatus('Refreshed saved building maps list.');
};

document.getElementById('btnUserAddPointToggle').onclick = () => {
    state.userCanvasAction = state.userCanvasAction === 'selfMapAdd' ? 'navigate' : 'selfMapAdd';
    state.selectedNodeForEdge = null;
    setStatus(state.userCanvasAction === 'selfMapAdd'
        ? 'Self-Map Add mode active: click on the map to add new points.'
        : 'Navigation mode active: click rooms to set Start & Stops.');
};

document.getElementById('btnUserConnectToggle').onclick = () => {
    state.userCanvasAction = state.userCanvasAction === 'selfMapConnect' ? 'navigate' : 'selfMapConnect';
    state.selectedNodeForEdge = null;
    setStatus(state.userCanvasAction === 'selfMapConnect'
        ? 'Self-Map Connect mode active: click two points on the same floor to link them.'
        : 'Navigation mode active.');
};

document.getElementById('btnUserSaveCustomMap').onclick = () => {
    saveBuildingToStorage(state.building);
    populateUserSelectors();
    setStatus(`Saved "${state.building.name}" to Local Storage.`);
};

document.getElementById('userMapUpload').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
        const img = new Image();
        img.onload = async () => {
            const customId = 'user_custom_' + Date.now();
            const customBldg = {
                id: customId,
                name: `${file.name.replace(/\.[^/.]+$/, '')} (Custom Upload)`,
                floors: [
                    {
                        id: 'user_f1',
                        name: 'Uploaded Floor',
                        pixelsPerMeter: 20,
                        imageDataUrl: ev.target.result,
                        nodes: [],
                        edges: []
                    }
                ],
                interFloorLinks: []
            };
            floorImageCache['user_f1'] = img;
            state.building = customBldg;
            state.activeFloorId = 'user_f1';
            state.activePath = [];
            state.targetStops = [''];
            state.flaggedNodes.clear();
            await triggerAutoVisionMapping(customBldg.floors[0], ev.target.result);
        };
        img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
};

document.getElementById('btnAddTarget').onclick = () => {
    state.targetStops.push('');
    populateUserSelectors();
};

document.getElementById('btnAddMultipleTargets').onclick = () => {
    state.targetStops.push('', '');
    populateUserSelectors();
    setStatus('Added two extra destination slots.');
};

document.getElementById('btnToggleClosure').onclick = () => {
    const nodeId = document.getElementById('closureNodeSelect').value;
    const reason = document.getElementById('flagReasonSelect').value || 'closed';
    if (!nodeId) return;
    if (state.flaggedNodes.has(nodeId)) {
        state.flaggedNodes.delete(nodeId);
    } else {
        state.flaggedNodes.set(nodeId, reason);
    }
    renderFlaggedTags();
    setStatus('Updated point flag status. Recalculating active route if present...');
    if (state.activePath.length > 0) document.getElementById('btnFindPath').click();
};

document.getElementById('btnFindPath').onclick = () => {
    const startId = document.getElementById('startNode').value;
    const validTargets = state.targetStops.filter(Boolean);

    if (!startId || validTargets.length === 0) {
        setStatus('Select a Starting Point and at least one Destination Stop.');
        return;
    }

    const result = computeMultiTargetRoute(startId, validTargets);
    if (!result) {
        state.activePath = [];
        document.getElementById('routeResult').classList.add('hidden');
        setStatus('No valid path found! Check if a required corridor/stair is flagged closed.');
        return;
    }

    state.activePath = result.fullPath;

    const startNodeObj = result.nodesMap.get(startId);
    if (startNodeObj) state.activeFloorId = startNodeObj.floorId;
    renderFloorTabs();

    const stepList = document.getElementById('stepList');
    stepList.innerHTML = '';
    const visitedFloors = new Set();

    result.fullPath.forEach((nid, idx) => {
        const node = result.nodesMap.get(nid);
        visitedFloors.add(node.floorName);
        const li = document.createElement('li');

        if (idx === 0) {
            li.textContent = `Start at ${node.name} (${node.floorName})`;
        } else {
            const prevNode = result.nodesMap.get(result.fullPath[idx - 1]);
            if (prevNode.floorId !== node.floorId) {
                li.innerHTML = `<strong>Take Stairs/Lift</strong> from ${prevNode.floorName} to <strong>${node.floorName}</strong> (${node.name})`;
            } else if (result.orderedStops.includes(nid)) {
                li.innerHTML = `<strong>Stop at Destination: ${node.name}</strong> (${node.floorName})`;
            } else {
                li.textContent = `Walk via ${node.name}`;
            }
        }
        stepList.appendChild(li);
    });

    document.getElementById('totalDist').textContent = result.totalDistance.toFixed(1);
    document.getElementById('stopCount').textContent = result.orderedStops.length;
    document.getElementById('floorsTraversed').textContent = visitedFloors.size;
    document.getElementById('routeResult').classList.remove('hidden');
    setStatus(`Shortest route computed (${result.totalDistance.toFixed(1)}m, ${result.orderedStops.length} stop(s), ${visitedFloors.size} floor(s)).`);
};

document.getElementById('btnClearPath').onclick = () => {
    state.activePath = [];
    document.getElementById('routeResult').classList.add('hidden');
    renderFloorTabs();
    setStatus('Route cleared.');
};

function setStatus(msg) {
    document.getElementById('statusText').textContent = msg;
}

// ============================================================================
// 8. INITIALIZATION
// ============================================================================
function initApp() {
    const saved = migrateLegacyStorageIfNeeded();
    state.building = JSON.parse(JSON.stringify(saved[0]));
    hydrateFloorImages(state.building);
    state.activeFloorId = state.building.floors[0].id;
    renderCanvas();
}

initApp();
