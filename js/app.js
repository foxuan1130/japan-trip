const KEY = 'japan_trip_v1_1';
const dates = ['12/28', '12/29', '12/30', '12/31', '01/01', '01/02', '01/03', '01/04', '01/05', '01/06', '01/07'];
const seed = {
    day: 0,
    items: [],
    expenses: [],
    tasks: []
};

const $ = id => document.getElementById(id);
const yen = n => '¥' + Number(n || 0).toLocaleString('ja-JP');
const TWD_CENTS_PER_JPY = 21;
const approximateTwd = jpy =>
    '約 NT$' + Math.round(jpy * TWD_CENTS_PER_JPY / 100).toLocaleString('zh-TW');
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[ch]);
const makeId = () => typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

let state;
try {
    const stored = JSON.parse(localStorage.getItem(KEY));
    state = stored && Array.isArray(stored.items) && Array.isArray(stored.expenses) && Array.isArray(stored.tasks)
        ? stored : structuredClone(seed);
} catch (error) {
    state = structuredClone(seed);
}
let day = Number.isInteger(state.day) && state.day >= 0 && state.day < dates.length ? state.day : 0;
let map = null;
let layer = null;
let taskFilter = 'CCX';
let listType = 'prep';

function save() {
    state.day = day;
    try {
        localStorage.setItem(KEY, JSON.stringify(state));
    } catch (error) {
        console.warn('無法儲存到 localStorage', error);
    }
}

async function loadCloudData(session) {
    const client = window.supabaseClient;

    if (!client) {
        console.warn('⚠️ Supabase 尚未初始化');
        return null;
    }

    const { data, error } = await client
        .from('trip_data')
        .select('data, version')
        .eq('id', 'japan-trip')
        .abortSignal(session.signal)
        .maybeSingle();

    if (session !== tripSession) return null;

    if (error) {
        console.error('❌ 雲端讀取失敗：', error.message);
        return null;
    }

    if (!data) {
        console.warn('⚠️ 雲端尚無旅行資料');
        return null;
    }

    console.log('☁️ 雲端旅行資料讀取成功');
    return {
        trip: data.data,
        version: data.version
    };
}

let cloudReady = false;

let cloudVersion = null;

// 記錄目前雲端版本對應的原始資料
let cloudBaseState = null;

let cloudSaveQueue = Promise.resolve();
// 記錄本機修改次數，判斷同步期間是否又有新操作
let cloudChangeRevision = 0;

let cloudSyncBlocked = false;
let tripUserId = null;
let tripSession = null;

class DetachedTripSessionError extends Error {}

function assertTripSession(session) {
    if (session !== tripSession) {
        throw new DetachedTripSessionError('登入狀態已變更，已停止同步');
    }
}

const PENDING_SYNC_KEY = 'japan_trip_v1_1_pending';

function backupPendingSync(snapshot, expectedVersion) {
    try {
        
        const backup = {
            backupId: crypto.randomUUID(),
            savedAt: new Date().toISOString(),
            expectedVersion: expectedVersion,
            data: structuredClone(snapshot)
        };


        localStorage.setItem(
            PENDING_SYNC_KEY,
            JSON.stringify(backup)
        );

        console.log('💾 待同步資料已備份到本機');
        return true;
    } catch (error) {
        console.error('❌ 無法備份待同步資料：', error);
        return false;
    }
}

function clearPendingSyncIfMatched(snapshot) {
    try {
        const raw = localStorage.getItem(PENDING_SYNC_KEY);

        if (!raw) return;

        const backup = JSON.parse(raw);

        // 只有備份內容與剛同步成功的資料一致，才允許清除
        if (JSON.stringify(backup.data) === JSON.stringify(snapshot)) {
            localStorage.removeItem(PENDING_SYNC_KEY);
            console.log('✅ 已清除成功同步的本機備份');
        } else {
            console.log('📦 保留較新的待同步備份');
        }
    } catch (error) {
        console.error('❌ 檢查待同步備份失敗：', error);
    }
}

function checkPendingSyncOnStartup() {
    try {
        const raw = localStorage.getItem(PENDING_SYNC_KEY);

        if (!raw) {
            console.log('✅ 沒有待同步備份');
            return false;
        }

        const backup = JSON.parse(raw);

        if (
            !backup ||
            !backup.backupId ||
            !backup.data ||
            !Array.isArray(backup.data.items) ||
            !Array.isArray(backup.data.tasks) ||
            !Array.isArray(backup.data.expenses)
        ) {
            console.warn('⚠️ 待同步備份格式異常，請勿清除');
            return true;
        }

        console.warn(
            '📦 發現尚未確認同步的本機備份',
            {
                backupId: backup.backupId,
                savedAt: backup.savedAt,
                expectedVersion: backup.expectedVersion
            }
        );

        return true;
    } catch (error) {
        console.error('❌ 無法檢查待同步備份：', error);
        return true;
    }
}
// 比較資料內容，忽略物件欄位順序
function isSameData(a, b) {
    if (a === b) return true;

    if (a === null || b === null ||
        typeof a !== 'object' || typeof b !== 'object') {
        return false;
    }

    if (Array.isArray(a) !== Array.isArray(b)) {
        return false;
    }

    if (Array.isArray(a)) {
        return a.length === b.length &&
            a.every((value, index) =>
                isSameData(value, b[index])
            );
    }

    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();

    return keysA.length === keysB.length &&
        keysA.every((key, index) =>
            key === keysB[index] &&
            isSameData(a[key], b[key])
        );
}
// 三方合併：原始資料、本機資料、最新雲端資料
function mergeTripData(base, local, remote) {
    const merged = {};

    for (const type of ['items', 'expenses', 'tasks']) {
        const original = new Map(
            (base[type] || []).map(x => [String(x.id), x])
        );

        const localMap = new Map(
            (local[type] || []).map(x => [String(x.id), x])
        );

        const remoteMap = new Map(
            (remote[type] || []).map(x => [String(x.id), x])
        );

        const ids = new Set([
            ...original.keys(),
            ...localMap.keys(),
            ...remoteMap.keys()
        ]);

        const result = [];

        for (const id of ids) {
            const before = original.get(id);
            const mine = localMap.get(id);
            const theirs = remoteMap.get(id);

            const changedLocally = !isSameData(before, mine);

            const changedRemotely = !isSameData(before, theirs);

            if (changedLocally && changedRemotely) {
                if (!isSameData(mine, theirs)) {
                    throw new Error(
                        `資料衝突：${type} 中的 ${id} 被雙方同時修改`
                    );
                }
            }

            const chosen = changedLocally ? mine : theirs;

            if (chosen !== undefined) {
                result.push(chosen);
            }
        }

        merged[type] = result;
    }

    return merged;
}
// 等待指定毫秒數
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// 發生版本衝突時，重新讀取並安全合併
async function retryVersionConflict(snapshot, baseSnapshot, session) {
    const client = window.supabaseClient;

    if (!baseSnapshot) {
        throw new Error('缺少原始版本，無法安全合併');
    }

    // 最多重試 3 次
    for (let attempt = 1; attempt <= 3; attempt++) {
        console.warn(`⚠️ 版本衝突，3 秒後進行第 ${attempt} 次重試`);

        await sleep(3000);
        assertTripSession(session);

        // 取得最新雲端資料與版本
        const cloud = await loadCloudData(session);
        assertTripSession(session);

        if (!cloud) {
            throw new Error('無法取得最新雲端資料');
        }

        // 使用三方合併，避免覆蓋另一人的修改
        const merged = mergeTripData(
            baseSnapshot,
            snapshot,
            cloud.trip
        );

        // 保留較新的本機待同步資料，不直接覆蓋備份
        // 合併結果先保存在 merged，等待雲端確認成功
        console.log('☁️ 已完成安全合併，準備嘗試同步');

        const { data, error } = await client.rpc(
            'update_trip_safely',
            {
                p_trip_id: 'japan-trip',
                p_expected_version: cloud.version,
                p_new_data: merged
            }
        ).abortSignal(session.signal);

        assertTripSession(session);

        if (error) throw error;

        const result = data?.[0];

        if (result?.update_success) {
            return {
                merged,
                version: Number(result.new_version)
            };
        }
    }

    throw new Error('版本衝突重試 3 次仍未成功');
}


function queueCloudSave() {
    if (!cloudReady || cloudSyncBlocked) {
        return Promise.reject(
            new Error('雲端同步目前不可用')
        );
    }

    const session = tripSession;

    // 每次編輯都增加修改版本
    cloudChangeRevision++;

    // 立即備份最新資料
    const pendingSnapshot = structuredClone(state);
    delete pendingSnapshot.day;

    if (!backupPendingSync(pendingSnapshot, cloudVersion)) {
        cloudSyncBlocked = true;
        cloudReady = false;
        setEditingLocked(true);

        return Promise.reject(
            new Error('本機備份失敗，已停止雲端同步')
        );
    }

    cloudSaveQueue = cloudSaveQueue
        .catch(() => {
            // 保留佇列，但不解除同步鎖定
        })
        .then(async () => {
            assertTripSession(session);
            const client = window.supabaseClient;

            // 若同步期間再次編輯，繼續處理最新資料
            while (true) {
                if (cloudSyncBlocked) {
                    throw new Error('雲端同步已暫停');
                }

                const startingRevision = cloudChangeRevision;

                const snapshot = structuredClone(state);
                delete snapshot.day;

                const baseSnapshot = structuredClone(cloudBaseState);

                // 每次上傳前確認有完整備份
                if (!backupPendingSync(snapshot, cloudVersion)) {
                    throw new Error('待同步資料備份失敗');
                }

                const { data, error } = await client.rpc(
                    'update_trip_safely',
                    {
                        p_trip_id: 'japan-trip',
                        p_expected_version: cloudVersion,
                        p_new_data: snapshot
                    }
                ).abortSignal(session.signal);

                assertTripSession(session);

                if (error) throw error;

                const result = data?.[0];

                let savedSnapshot = snapshot;
                let savedVersion;

                if (!result?.update_success) {
                    console.warn('⚠️ 版本衝突，開始安全合併');

                    const retryResult = await retryVersionConflict(
                        snapshot,
                        baseSnapshot,
                        session
                    );
                    assertTripSession(session);

                    savedSnapshot = retryResult.merged;
                    savedVersion = retryResult.version;
                } else {
                    savedVersion = Number(result.new_version);
                }

                // 雲端成功寫入後更新基準
                cloudVersion = savedVersion;
                cloudBaseState = structuredClone(savedSnapshot);

                // 合併同步期間新增的本機修改
                const latestSnapshot = structuredClone(state);
                delete latestSnapshot.day;

                const updatedState = mergeTripData(
                    snapshot,
                    latestSnapshot,
                    savedSnapshot
                );

                state = {
                    ...updatedState,
                    day
                };

                save();
                render();

                // 檢查同步期間是否發生新的編輯
                const changedDuringSync =
                    cloudChangeRevision !== startingRevision;

                const currentSnapshot = structuredClone(state);
                delete currentSnapshot.day;

                if (!changedDuringSync &&
                    JSON.stringify(currentSnapshot) ===
                    JSON.stringify(savedSnapshot)) {

                    // 確認沒有新修改，才能清除對應備份
                    clearPendingSyncIfMatched(snapshot);

                    console.log(
                        '☁️ 所有修改已安全同步，版本：',
                        cloudVersion
                    );

                    break;
                }

                // 有新修改，保留完整資料並再次同步
                console.log('🔄 同步期間有新修改，繼續同步');

                if (!backupPendingSync(
                    currentSnapshot,
                    cloudVersion
                )) {
                    throw new Error('最新資料備份失敗');
                }
            }
        })
        .catch(error => {
            assertTripSession(session);
            cloudSyncBlocked = true;
            cloudReady = false;
            setEditingLocked(true);

            console.error(
                '❌ 雲端同步已暫停：',
                error.message
            );

            throw error;
        });

    return cloudSaveQueue;
}


function dayItems() {
    const items = state.items.filter(
        item => item.date === dates[day]
    );

    // 有時間的行程依時間排序
    const timed = items
        .filter(item => item.time)
        .sort((a, b) => a.time.localeCompare(b.time));

    // 沒時間的行程依儲存順序插入
    const result = [...timed];

    items.forEach(item => {
        if (item.time) return;

        // 找到此行程在儲存順序中前面的行程
        const index = items.indexOf(item);
        const previous = items.slice(0, index)
            .reverse()
            .find(x => result.some(r => r.id === x.id));

        if (previous) {
            const position = result.findIndex(
                x => x.id === previous.id
            );
            result.splice(position + 1, 0, item);
        } else {
            result.unshift(item);
        }
    });

    return result;
}


function dayExpenses(date = dates[day]) {
    return state.expenses.filter(item => item.date === date);
}

function initMap() {
    if (!window.L) {
        $('map').textContent = '地圖載入失敗，請檢查網路連線。';
        return;
    }
    map = L.map('map', { scrollWheelZoom: false }).setView([34.68, 135.51], 12);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors',
        maxZoom: 19
    }).addTo(map);
    layer = L.layerGroup().addTo(map);
}
const markersById = new Map();
function renderMap() {
    if (!map || !layer) return;
    layer.clearLayers();
    markersById.clear();
    const points = dayItems().filter(item =>
        item.lat !== '' && item.lat != null && item.lng !== '' && item.lng != null &&
        Number.isFinite(Number(item.lat)) && Number.isFinite(Number(item.lng)) &&
        Math.abs(Number(item.lat)) <= 90 && Math.abs(Number(item.lng)) <= 180
    );
    points.forEach((item, index) => {
        const icon = L.divIcon({
            html: `<div class="pin">${index + 1}</div>`,
            iconSize: [29, 29],
            iconAnchor: [14, 14],
            className: ''
        });
        const marker = L.marker([Number(item.lat), Number(item.lng)], { icon }).addTo(layer);
        const popup = document.createElement('div');
        const label = document.createElement('span');
        label.textContent = `${item.name} · `;
        const link = document.createElement('a');
        link.href = 'https://www.google.com/maps/search/?api=1&query=' +
            encodeURIComponent(`${item.lat},${item.lng}`);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = '開啟 Google Maps ↗';
        popup.append(label, link);
        marker.bindPopup(popup);
        markersById.set(String(item.id), marker);
    });
    if (points.length > 1) {
        L.polyline(points.map(item => [Number(item.lat), Number(item.lng)]), {
            color: '#c87976', weight: 3, dashArray: '7 8'
        }).addTo(layer);
    }
    if (points.length) {
        map.fitBounds(L.latLngBounds(points.map(item => [Number(item.lat), Number(item.lng)])).pad(0.25), { maxZoom: 14 });
    } else {
        map.setView([34.68, 135.51], 11);
    }
}

function renderSummary() {
    const expenses = dayExpenses();
    const ccxOwes = expenses.filter(x => x.payer === 'Josh').reduce((sum, x) => sum + Number(x.ccx), 0);
    const joshOwes = expenses.filter(x => x.payer === 'CCX').reduce((sum, x) => sum + Number(x.josh), 0);
    $('ccxOwes').textContent = yen(ccxOwes);
    $('joshOwes').textContent = yen(joshOwes);
    $('summaryDate').textContent = `${dates[day]} · 日本旅程`;
    $('detailTable').innerHTML = expenses.length
        ? `<div style="overflow:auto"><table><thead><tr><th>項目</th><th>金額</th><th>付款人</th><th>CCX 負擔</th><th>Josh 負擔</th></tr></thead><tbody>${expenses.map(x => `
            <tr><td>${esc(x.name)}</td><td>${yen(x.total)}</td><td>${esc(x.payer)}</td><td>${yen(x.ccx)}</td><td>${yen(x.josh)}</td></tr>
        `).join('')}</tbody></table></div>`
        : '<p class="empty">這天還沒有消費紀錄</p>';
    $('netSettle').textContent = ccxOwes === joshOwes
        ? '互抵後：兩人已結清'
        : ccxOwes > joshOwes
            ? `互抵後：CCX 應付 Josh ${yen(ccxOwes - joshOwes)}`
            : `互抵後：Josh 應付 CCX ${yen(joshOwes - ccxOwes)}`;
}

function linkify(text) {
    const safeText = esc(text || '');

    return safeText.replace(
        /https?:\/\/[^\s<>"']+/gi,
        url => {
            return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
        }
    );
}

function renderItems() {
    const items = dayItems();
    $('itinerary').innerHTML = items.length ? items.map(item => `
        <div class="item" draggable="true" data-id="${esc(item.id)}">
            <div class="grip" title="拖曳排序">⠿</div>
            <div class="itemmain">
                <div class="itemtop"><strong>${esc(item.time)}　${esc(item.name)}</strong></div>
                ${item.place ? `<div class="sub">📍 ${esc(item.place)}</div>` : ''}
                <div class="desc">${linkify(item.desc)}</div>
            </div>

            <div class="actions">
                <button type="button" data-edit="${esc(item.id)}" title="編輯"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil preview-icon"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button>
                <button type="button" data-del="${esc(item.id)}" title="刪除"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash preview-icon"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
            </div>

        </div>
    `).join('') : '<div class="panel empty">這天還沒有行程，按下方按鈕新增吧！</div>';

    let dragId = null;
    document.querySelectorAll('.item').forEach(element => {
        element.addEventListener('dragstart', event => {
            dragId = element.dataset.id;
            element.classList.add('dragging');
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', dragId);
        });
        element.addEventListener('dragend', () => element.classList.remove('dragging'));
        element.addEventListener('dragover', event => event.preventDefault());
        element.addEventListener('drop', event => {
            event.preventDefault();
            reorder(dragId || event.dataTransfer.getData('text/plain'), element.dataset.id);
        });
    });
    document.querySelectorAll('[data-edit]').forEach(button => {
        button.onclick = () => openItem(button.dataset.edit);
    });
    document.querySelectorAll('[data-del]').forEach(button => {
        button.onclick = () => {
            if (!confirm('確定刪除這個行程？')) return;
            state.items = state.items.filter(item => item.id !== button.dataset.del);
            save();
            render();
            
            queueCloudSave()?.catch(error => {
                if (error instanceof DetachedTripSessionError) return;
                console.error('❌ 刪除行程同步失敗：', error);
                alert('刪除行程的雲端同步失敗！請保留本機資料，暫時不要重新整理。');
            });

        };
    });
        // 點擊行程卡片，地圖自動定位到該景點
    document.querySelectorAll('.item').forEach(element => {
        element.addEventListener('click', event => {
            // 點擊編輯、刪除按鈕時不觸發定位
            if (event.target.closest('button')) return;

            const item = state.items.find(item => item.id === element.dataset.id);
            if (!item) return;

            const lat = Number(item.lat);
            const lng = Number(item.lng);


            // 沒有有效座標就不定位
            if (item.lat === '' || item.lng === '' ||
                !Number.isFinite(lat) || !Number.isFinite(lng) ||
                Math.abs(lat) > 90 || Math.abs(lng) > 180) return;

            // 滾動到地圖
            $('map').scrollIntoView({
                behavior: 'smooth',
                block: 'center'
            });

            // 地圖移動並放大
            if (map) {
                map.invalidateSize();
                map.flyTo([lat, lng], 16, {
                    duration: 1.2
                });
                const marker = markersById.get(String(item.id));
                if (marker) {
                    map.once('moveend', () => {
                        marker.openPopup();
                    });
                }
            }
        });
    });
    enableTouchSort();
}


function reorder(from, to) {
    if (!cloudReady || cloudSyncBlocked) {
        console.warn('🔒 雲端尚未準備完成，禁止調整行程順序');
        return;
    }
    if (!from || !to || from === to) return;

    const items = dayItems();
    const fromIndex = items.findIndex(item => item.id === from);
    const toIndex = items.findIndex(item => item.id === to);

    if (fromIndex < 0 || toIndex < 0) return;

    const [moved] = items.splice(fromIndex, 1);
    items.splice(toIndex, 0, moved);

    state.items = [
        ...state.items.filter(item => item.date !== dates[day]),
        ...items
    ];

    save();
    render();

    // 拖曳排序完成後，自動同步至 Supabase
    queueCloudSave()?.catch(error => {
        if (error instanceof DetachedTripSessionError) return;
        console.error('❌ 行程排序同步失敗：', error);
        alert('行程排序尚未成功同步至雲端，請先不要重新整理網頁。');
    });
}


function enableTouchSort() {
    document.querySelectorAll('.grip').forEach(grip => {
        let source = null;
        grip.addEventListener('pointerdown', event => {
            if (event.pointerType === 'mouse') return;
            source = grip.closest('.item')?.dataset.id;
            grip.setPointerCapture(event.pointerId);
        });
        grip.addEventListener('pointerup', event => {
            if (!source) return;
            const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.item');
            const destination = target?.dataset.id;
            const previous = source;
            source = null;
            if (destination) reorder(previous, destination);
        });
        grip.addEventListener('pointercancel', () => { source = null; });
    });
}



function renderExpenses() {
    $('expenseRecordCount').textContent = `共 ${state.expenses.length} 筆消費紀錄`;

    const totals = { ccx: 0, josh: 0, total: 0 };
    for (const expense of state.expenses) {
        totals.ccx += Number(expense.ccx || 0);
        totals.josh += Number(expense.josh || 0);
        totals.total += Number(expense.total || 0);
    }
    $('expenseSummaryCcx').textContent = yen(totals.ccx);
    $('expenseSummaryJosh').textContent = yen(totals.josh);
    $('expenseSummaryTotal').textContent = yen(totals.total);
    $('expenseSummaryCcxTwd').textContent = approximateTwd(totals.ccx);
    $('expenseSummaryJoshTwd').textContent = approximateTwd(totals.josh);
    $('expenseSummaryTotalTwd').textContent = approximateTwd(totals.total);
    $('expenseSummaryRate').textContent =
        `固定匯率 ¥1 = NT$${(TWD_CENTS_PER_JPY / 100).toFixed(2)}`;

    const expenses = [...state.expenses].sort(
        (a, b) => dates.indexOf(a.date) - dates.indexOf(b.date)
    );

    $('allExpenses').innerHTML = expenses.length
        ? `
        <!-- 電腦版：保留表格 -->
        <div class="expenses-desktop" style="overflow:auto">
            <table>
                <thead>
                    <tr>
                        <th>日期</th>
                        <th>項目</th>
                        <th>總金額</th>
                        <th>付款人</th>
                        <th>CCX 負擔</th>
                        <th>Josh 負擔</th>
                        <th>操作</th>
                    </tr>
                </thead>
                <tbody>
                    ${expenses.map(x => `
                        <tr>
                            <td>${esc(x.date)}</td>
                            <td>${esc(x.name)}</td>
                            <td>${yen(x.total)}</td>
                            <td>${esc(x.payer)}</td>
                            <td>${yen(x.ccx)}</td>
                            <td>${yen(x.josh)}</td>
                            <td>
                                <button type="button" class="smallbtn"
                                    data-exedit="${esc(x.id)}">編輯</button>
                                <button type="button" class="smallbtn"
                                    data-exdel="${esc(x.id)}">刪除</button>
                            </td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>
        </div>

        <!-- 手機版：消費卡片 -->
        <div class="expenses-mobile">
            ${expenses.map(x => `
                <div class="expense-card">
                    <div class="expense-card-top">
                        <div class="expense-card-info">
                            <div class="expense-card-date">
                                ${esc(x.date)} · ${esc(x.name)}
                            </div>
                            <div class="expense-card-total-row">
                            <div class="expense-card-total">
                                ${yen(x.total)}
                            </div>
                                <div class="expense-card-actions">
                                <button type="button" class="smallbtn"
                                    data-exedit="${esc(x.id)}"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil preview-icon"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button>
                                <button type="button" class="smallbtn"
                                    data-exdel="${esc(x.id)}"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash preview-icon"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
                            </div>
                            </div>
                        </div>
                        <div class="expense-card-payer">
                            付款人：${esc(x.payer)}
                        </div>
                    </div>

                    <div class="expense-card-split">
                        <div>
                            <span>CCX 負擔</span>
                            <strong>${yen(x.ccx)}</strong>
                        </div>
                        <div>
                            <span>Josh 負擔</span>
                            <strong>${yen(x.josh)}</strong>
                        </div>
                    </div>

                    
                </div>
            `).join('')}
        </div>
        `
        : '<p class="empty">還沒有消費紀錄</p>';

    // 編輯消費
    document.querySelectorAll('[data-exedit]').forEach(button => {
        button.onclick = () => {
            editExpense(button.dataset.exedit);
        };
    });

    // 刪除消費
    document.querySelectorAll('[data-exdel]').forEach(button => {
        button.onclick = () => {
            if (!confirm('刪除這筆消費？')) return;

            state.expenses = state.expenses.filter(
                x => String(x.id) !== button.dataset.exdel
            );
            save();
            render();

            queueCloudSave().catch(error => {
                if (error instanceof DetachedTripSessionError) return;
                console.error('❌ 刪除旅費同步失敗：', error);
                alert('刪除旅費尚未成功同步，請先不要重新整理網頁。');
            });
        };
    });
}


function editExpense(id) {
    const expense = state.expenses.find(
        x => String(x.id) === String(id)
    );

    if (!expense) {
        alert('找不到這筆消費紀錄');
        return;
    }

    // 記住正在編輯的紀錄
    $('expenseEditId').value = expense.id;

    // 修改視窗標題
    $('expenseModalTitle').textContent = '編輯消費';

    // 將原本資料帶入表單
    $('expenseDate').value = expense.date;
    $('expenseName').value = expense.name;
    $('expenseTotal').value = expense.total;
    $('expensePayer').value = expense.payer;
    $('expenseCcx').value = expense.ccx;
    $('expenseJosh').value = expense.josh;

    // 開啟視窗
    $('expenseModal').classList.remove('hidden');
}

function migrateTasks() {
    // 只轉換舊格式，不重複轉換已經分配好的任務
    const migrated = [];

    state.tasks.forEach(task => {
        if (task.owner === 'CCX' || task.owner === 'Josh') {
            migrated.push(task);
        } else {
            // 沒有 owner 或標記為「共同」的舊任務
            // 複製成兩份，各自有獨立 ID 和完成狀態
            migrated.push({
                ...task,
                id: makeId(),
                owner: 'CCX'
            });

            migrated.push({
                ...task,
                id: makeId(),
                owner: 'Josh'
            });
        }
    });

    state.tasks = migrated;
}


function renderTasks() {

    const visibleTasks = state.tasks.filter(task =>
        task.owner === taskFilter &&
        (task.type || 'prep') === listType
    );


    const completed = visibleTasks.filter(task => task.done).length;

    $('taskProgress').textContent =
        `${taskFilter} 已完成 ${completed} / ${visibleTasks.length} 項`;

    $('checklist').innerHTML = visibleTasks.length
        ? visibleTasks.map(task => `
            <div class="checkline">
                <input
                    type="checkbox"
                    data-task="${esc(task.id)}"
                    ${task.done ? 'checked' : ''}
                >


                <div style="flex:1;min-width:0;">
                    <div style="${task.done ? 'text-decoration:line-through;color:#aaa' : ''}">
                        ${esc(task.text)}
                    </div>

                    
                ${task.note ? `<div class="task-note">${linkify(task.note)}</div>` : ''}

                
</div>

<div class="actions">
    <button
        type="button"
        class="smallbtn"
        data-taskedit="${esc(task.id)}"
        title="編輯"
    >
        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>
            <path d="m15 5 4 4"/>
        </svg>
    </button>

    <button
        type="button"
        class="smallbtn"
        data-taskdel="${esc(task.id)}"
        title="刪除"
    >
        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10 11v6"/>
            <path d="M14 11v6"/>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>
            <path d="M3 6h18"/>
            <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
        </svg>
    </button>
</div>

            </div>
        `).join('')
        : '<p class="empty">目前沒有待辦事項</p>';

    document.querySelectorAll('[data-task]').forEach(input => {
        input.onchange = () => {
            if (!cloudReady || cloudSyncBlocked) {
                input.checked = !input.checked;
                alert('雲端同步尚未就緒，目前無法修改待辦。');
                return;
            }
            const task = state.tasks.find(
                x => x.id === input.dataset.task
            );

            
            if (task) {
                task.done = input.checked;
                save();
                render();

                // 勾選狀態變更後同步 Supabase
                queueCloudSave().catch(error => {
                    if (error instanceof DetachedTripSessionError) return;
                    console.error('❌ 待辦同步失敗：', error);
                    alert('待辦尚未成功同步，請先不要重新整理網頁。');
                });
            }

        };
    });

document.querySelectorAll('[data-taskedit]').forEach(button => {
    button.onclick = () => {
        const task = state.tasks.find(
            x => String(x.id) === button.dataset.taskedit
        );

        if (!task) return;

        // 自動填入原本的名稱與備註
        $('taskEditId').value = task.id;
        $('taskEditName').value = task.text;
        $('taskEditNote').value = task.note || '';

        // 打開編輯視窗
        $('taskEditModal').classList.remove('hidden');
    };
});

document.querySelectorAll('[data-taskdel]').forEach(button => {
    button.onclick = () => {
        if (!cloudReady || cloudSyncBlocked) {
            alert('雲端同步尚未就緒，目前無法刪除待辦。');
            return;
        }
        state.tasks = state.tasks.filter(
            x => x.id !== button.dataset.taskdel
        );

        save();
        render();

        // 刪除待辦後同步 Supabase
        queueCloudSave().catch(error => {
            if (error instanceof DetachedTripSessionError) return;
            console.error('❌ 刪除待辦同步失敗：', error);
            alert('刪除待辦尚未成功同步，請先不要重新整理網頁。');
        });
    };
});  

    
    document.querySelectorAll('.task-filter[data-owner]').forEach(button => {
        button.classList.toggle(
            'active',
            button.dataset.owner === taskFilter
        );
    });
    
    document.querySelectorAll('.task-filter[data-list]').forEach(button => {
        button.classList.toggle(
            'active',
            button.dataset.list === listType
        );
    });
}


document.querySelectorAll('.task-filter[data-owner]').forEach(button => {
    button.onclick = () => {
        taskFilter = button.dataset.owner;
        renderTasks();
    };
});


document.querySelectorAll('.task-filter[data-list]').forEach(button => {
    button.onclick = () => {
        listType = button.dataset.list;
        renderTasks();
    };
});

$('cancelTaskEdit').onclick = () => {
    $('taskEditModal').classList.add('hidden');
};

$('taskEditForm').onsubmit = event => {
    event.preventDefault();

    if (!cloudReady || cloudSyncBlocked) {
        alert('雲端同步尚未就緒，目前無法編輯清單。');
        return;
    }

    const task = state.tasks.find(
        x => String(x.id) === $('taskEditId').value
    );

    if (!task) {
        alert('找不到這個清單項目。');
        return;
    }

    const name = $('taskEditName').value.trim();
    const note = $('taskEditNote').value.trim();

    if (!name) {
        alert('請輸入項目名稱。');
        return;
    }

    task.text = name;
    task.note = note;

    save();
    render();

    $('taskEditModal').classList.add('hidden');

    queueCloudSave().catch(error => {
        if (error instanceof DetachedTripSessionError) return;
        console.error('❌ 編輯清單同步失敗：', error);
        alert('雲端同步失敗，請先不要重新整理網頁。');
    });
};






function render() {
    state.day = day;

    $('dayTitle').textContent =
        `${dates[day]} ｜ ${day === 0 ? '大阪・市區' : '每日行程'}`;

    $('prevDay').disabled = day === 0;
    $('nextDay').disabled = day === dates.length - 1;

    renderSummary();
    renderItems();
    renderMap();
    renderExpenses();
    renderTasks();

    // 每次重建畫面後，重新套用編輯鎖定
    setEditingLocked(!cloudReady || cloudSyncBlocked);
}


function openItem(id) {
    const item = state.items.find(x => x.id === id);
    $('modalTitle').textContent = item ? '編輯行程' : '新增行程';
    $('editId').value = item?.id || '';
    $('editDate').value = item?.date || dates[day];
    $('editTime').value = item?.time || '';
    $('editName').value = item?.name || '';
    $('editPlace').value = item?.place || '';
    $('editLat').value = item?.lat ?? '';
    $('editLng').value = item?.lng ?? '';
    $('editDesc').value = item?.desc || '';
    $('lookupStatus').textContent = '';
    $('placeResults').innerHTML = '';
    $('placeResults').classList.add('hidden');
    $('modal').classList.remove('hidden');
}


$('prevDay').onclick = () => {
    if (day > 0) {
        day--;
        if (cloudReady && !cloudSyncBlocked) save();
        render();
    }
};

$('nextDay').onclick = () => {
    if (day < dates.length - 1) {
        day++;
        if (cloudReady && !cloudSyncBlocked) save();
        render();
    }
};

$('toggleDetail').onclick = () => {
    const isOpen = !$('detail').classList.toggle('hidden');
    $('toggleDetail').textContent = isOpen ? '收合⬆️' : '明細⬇️';
    $('toggleDetail').setAttribute('aria-expanded', String(isOpen));
};


function switchTab(tabId) {
    document.querySelectorAll('nav button[data-tab]').forEach(button => {
        button.classList.toggle('active', button.dataset.tab === tabId);
    });

    document.querySelectorAll('.tabpage').forEach(page => {
        page.classList.toggle('active', page.id === tabId);
    });

    // 記住目前頁面
    localStorage.setItem('japan_trip_active_tab', tabId);

    // 切回行程表時重新調整地圖
    if (tabId === 'schedule' && map) {
        setTimeout(() => map.invalidateSize(), 100);
    }
}

// 點擊導覽列切換頁面
document.querySelectorAll('nav button[data-tab]').forEach(button => {
    button.onclick = () => switchTab(button.dataset.tab);
});

// 重新整理後恢復上次頁面
const savedTab = localStorage.getItem('japan_trip_active_tab');
const validTabs = [...document.querySelectorAll('nav button[data-tab]')]
    .map(button => button.dataset.tab);

switchTab(validTabs.includes(savedTab) ? savedTab : 'schedule');


$('addItem').onclick = () => openItem();
$('cancelEdit').onclick = () => $('modal').classList.add('hidden');
$('editForm').onsubmit = event => {
    event.preventDefault();

    if (!cloudReady || cloudSyncBlocked) {
        alert('雲端尚未準備完成或同步已暫停，目前無法修改行程。');
        return;
    }

    const id = $('editId').value;
    const latText = $('editLat').value.trim();
    const lngText = $('editLng').value.trim();
    if ((latText === '') !== (lngText === '')) {
        alert('請同時填寫緯度與經度，或兩欄都留空。');
        return;
    }
    const item = {
        id: id || makeId(),
        date: $('editDate').value,
        time: $('editTime').value,
        name: $('editName').value.trim(),
        place: $('editPlace').value.trim(),
        lat: latText,
        lng: lngText,
        desc: $('editDesc').value.trim()
    };
    if (!item.name) return;
    if (id) state.items = state.items.map(x => x.id === id ? item : x);
    else state.items.push(item);
    $('modal').classList.add('hidden');
    
    day = Math.max(0, dates.indexOf(item.date));
    save();
    render();

    // 行程變更後，自動排隊儲存到 Supabase
    queueCloudSave()?.catch(error => {
        if (error instanceof DetachedTripSessionError) return;
        console.error('❌ 行程雲端同步失敗：', error);
        alert('雲端同步失敗！資料已保留在本機，請先不要重新整理網頁。');
    });

};


$('lookupPlace').onclick = async () => {
    const query = $('editPlace').value.trim();
    const status = $('lookupStatus');
    const resultsBox = $('placeResults');
    const searchButton = $('lookupPlace');

    resultsBox.innerHTML = '';
    resultsBox.classList.add('hidden');

    if (!query) {
        status.textContent = '請先輸入地點名稱';
        return;
    }

    status.textContent = '正在搜尋地點…';
    searchButton.disabled = true;

    try {
        const url = new URL(
            'https://nominatim.openstreetmap.org/search'
        );

        url.searchParams.set('format', 'jsonv2');
        url.searchParams.set('q', query);
        url.searchParams.set('limit', '5');
        url.searchParams.set('countrycodes', 'jp,tw');
        
        url.searchParams.set('addressdetails', '1');

        const response = await fetch(url.toString(), {
            headers: {
                'Accept-Language': 'zh-TW,ja,en'
            }
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const places = await response.json();

        if (places.length === 0) {
            status.textContent = '找不到地點，請換個名稱搜尋';
            return;
        }

        status.textContent =
            `找到 ${places.length} 個地點，請選擇：`;

        places.forEach(place => {
            const option = document.createElement('button');

            option.type = 'button';
            option.className = 'place-option';

            option.textContent = place.display_name;

            option.onclick = () => {
                $('editPlace').value =
                    place.name || place.display_name.split(',')[0];

                $('editLat').value = place.lat;
                $('editLng').value = place.lon;

                status.textContent =
                    '✅ 已選擇：' + place.display_name;

                resultsBox.innerHTML = '';
                resultsBox.classList.add('hidden');
            };

            resultsBox.appendChild(option);
        });

        resultsBox.classList.remove('hidden');

    } catch (error) {
        status.textContent = '搜尋失敗：' + error.message;
        console.error('地點搜尋失敗：', error);

    } finally {
        searchButton.disabled = false;
    }
};



$('addExpense').onclick = () => {
    // 清空表單
    $('expenseForm').reset();

    // 清除正在編輯的紀錄 ID
    $('expenseEditId').value = '';

    // 設定視窗標題
    $('expenseModalTitle').textContent = '新增消費';

    // 預設選擇目前日期
    $('expenseDate').value = dates[day];

    // 開啟消費視窗
    $('expenseModal').classList.remove('hidden');
};

$('cancelExpense').onclick = () => $('expenseModal').classList.add('hidden');

$('expenseForm').onsubmit = event => {
    event.preventDefault();

    if (!cloudReady || cloudSyncBlocked) {
        alert('雲端尚未準備完成或同步已暫停，目前無法修改旅費。');
        return;
    }

    const total = Number($('expenseTotal').value);
    const ccx = Number($('expenseCcx').value);
    const josh = Number($('expenseJosh').value);

    // 檢查金額
    if (
        ![total, ccx, josh].every(Number.isFinite) ||
        [total, ccx, josh].some(x => x < 0) ||
        total !== ccx + josh
    ) {
        alert('金額不能為負數，且 CCX 與 Josh 負擔加總必須等於總金額');
        return;
    }

    // 取得表單資料
    const expenseData = {
        date: $('expenseDate').value,
        name: $('expenseName').value.trim(),
        total: total,
        payer: $('expensePayer').value,
        ccx: ccx,
        josh: josh
    };

    // 檢查是否正在編輯
    const editId = $('expenseEditId').value;

    if (editId) {
        // 編輯模式：更新原本的紀錄
        const expense = state.expenses.find(
            e => String(e.id) === editId
        );

        if (!expense) {
            alert('找不到要編輯的消費紀錄');
            return;
        }

        Object.assign(expense, expenseData);

    } else {
        // 新增模式：建立新紀錄
        state.expenses.push({
            id: makeId(),
            ...expenseData
        });
    }

    // 關閉視窗並重新計算
    $('expenseModal').classList.add('hidden');
    $('expenseEditId').value = '';
    save();
    render();

    queueCloudSave().catch(error => {
        if (error instanceof DetachedTripSessionError) return;
        console.error('❌ 旅費同步失敗：', error);
        alert('旅費尚未成功同步至雲端，請先不要重新整理網頁。');
    });

};


$('addTask').onclick = () => {
    if (!cloudReady || cloudSyncBlocked) {
        alert('雲端尚未準備完成或同步已暫停，目前無法新增待辦。');
        return;
    }
    
    const text = $('newTask').value.trim();
    const note = $('newTaskNote').value.trim();

    if (!text) return;


    state.tasks.push({
        id: makeId(),
        text: text,
        note: note,
        owner: taskFilter,
        type: listType,
        done: false
    });


    $('newTask').value = '';
    $('newTaskNote').value = '';
    save();
    render();
    // 新增待辦後同步 Supabase
    queueCloudSave().catch(error => {
        if (error instanceof DetachedTripSessionError) return;
        console.error('❌ 新增待辦同步失敗：', error);
        alert('新增待辦尚未成功同步，請先不要重新整理網頁。');
    });
};

for (const id of ['editDate', 'expenseDate']) {
    $(id).innerHTML = dates.map(date => `<option value="${date}">${date}</option>`).join('');
}

function setEditingLocked(locked) {
    const selectors = [
        '#addItem',
        '#addTask',
        '#addExpense',
        '[data-edit]',
        '[data-del]',
        '[data-task]',
        '[data-taskedit]',
        '[data-taskdel]',
        '[data-exedit]',
        '[data-exdel]',
        '.grip'
    ];

    document.querySelectorAll(selectors.join(',')).forEach(element => {
        if (element.matches('.grip')) {
            element.style.pointerEvents = locked ? 'none' : '';
        } else {
            element.disabled = locked;
        }
    });
}

function setTripSession(session) {
    const userId = session?.user?.id ?? null;
    if (userId === tripUserId) return;

    tripUserId = userId;
    tripSession?.abort();
    tripSession = userId === null ? null : new AbortController();
    cloudReady = false;
    cloudVersion = null;
    cloudBaseState = null;
    setEditingLocked(true);
    $('pendingSyncRecovery')?.remove();
    for (const id of ['tripContent', 'modal', 'taskEditModal', 'expenseModal']) {
        $(id).classList.add('hidden');
    }

    if (tripSession) {
        const currentSession = tripSession;
        // The auth SDK may still hold its lock while notifying listeners.
        setTimeout(() => loadTripForSession(currentSession), 0);
    }
}

function showPendingSyncRecovery(session) {
    const backup = localStorage.getItem(PENDING_SYNC_KEY);
    if (backup === null) return;

    const banner = document.createElement('aside');
    banner.id = 'pendingSyncRecovery';
    banner.className = 'panel';
    banner.setAttribute('aria-label', '同步復原');

    const message = document.createElement('p');
    message.textContent = '已讀取雲端行程，但這個瀏覽器有一份未同步的備份，編輯暫停。';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '捨棄這份本機備份';
    button.onclick = () => {
        if (session !== tripSession || !cloudSyncBlocked) return;
        if (!confirm('確定捨棄這個瀏覽器尚未同步的變更？雲端行程不會被刪除。')) return;

        try {
            if (session !== tripSession || !cloudSyncBlocked) return;
            if (localStorage.getItem(PENDING_SYNC_KEY) !== backup) {
                alert('備份已改變。請重新整理後再確認；這次沒有刪除任何資料。');
                return;
            }
            localStorage.removeItem(PENDING_SYNC_KEY);
        } catch (error) {
            console.error('無法捨棄本機備份：', error);
            alert('無法捨棄本機備份，編輯仍維持暫停。');
            return;
        }

        button.disabled = true;
        // Load a fresh cloud version before editing is enabled again.
        window.location.reload();
    };

    banner.append(message, button);
    $('tripContent').prepend(banner);
}

async function loadTripForSession(session) {
    // Let the previous session's writes settle before reading the trip or checking its backup.
    await cloudSaveQueue.catch(() => {});
    if (session !== tripSession) return;

    if (checkPendingSyncOnStartup() && !cloudSyncBlocked) {
        cloudSyncBlocked = true;

        alert(
            '偵測到尚未確認同步的旅行資料備份。\n' +
            '為避免覆蓋資料，已暫停編輯。\n' +
            '請先不要清除瀏覽器資料。'
        );
    }

    let cloud;
    try {
        cloud = await loadCloudData(session);
    } catch (error) {
        if (session === tripSession) {
            console.error('❌ 雲端讀取失敗：', error);
        }
    }
    if (session !== tripSession) return;

    if (!cloud) {
        alert(
            '目前無法載入雲端旅行資料。\n' +
            '為避免資料不同步，已暫時停用編輯功能。\n' +
            '請確認已登入且網路正常，再重新整理網頁。'
        );
        return;
    }

    if (!Array.isArray(cloud.trip?.items) ||
        !Array.isArray(cloud.trip?.tasks) ||
        !Array.isArray(cloud.trip?.expenses) ||
        !Number.isSafeInteger(cloud.version) ||
        cloud.version < 1) {

        console.error('❌ 雲端資料格式不正確，保留本機資料');
        alert('雲端資料格式異常，已暫停編輯，請先檢查資料。');
        return;
    }

    state = cloud.trip;
    state.day = day;
    $('tripContent').classList.remove('hidden');
    if (!map) initMap();
    requestAnimationFrame(() => {
        if (session === tripSession && map) {
            map.invalidateSize();
            renderMap();
        }
    });

    // 記住目前雲端版本與對應的原始資料
    cloudVersion = cloud.version;
    cloudBaseState = structuredClone(cloud.trip);
    delete cloudBaseState.day;

    render();
    cloudReady = !cloudSyncBlocked;
    setEditingLocked(!cloudReady);
    if (cloudSyncBlocked) {
        try {
            showPendingSyncRecovery(session);
        } catch (error) {
            console.error('無法顯示本機備份復原：', error);
        }
    }

    console.log('✅ Japan Trip 已載入雲端資料');
}

migrateTasks();
setEditingLocked(true);
