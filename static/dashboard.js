// --- Light/Dark/System Mode Logic ---
function setThemeMode(mode) {
    localStorage.themeMode = mode;
    const isDark = mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', isDark);['light', 'system', 'dark'].forEach(m => {
        const btn = document.getElementById(`btn-${m}`);
        if (btn) {
            if (m === mode) {
                btn.classList.add('bg-white', 'dark:bg-gray-700', 'shadow-sm', 'text-primary-500');
                btn.classList.remove('text-gray-500', 'hover:text-gray-900', 'dark:hover:text-gray-100');
            } else {
                btn.classList.remove('bg-white', 'dark:bg-gray-700', 'shadow-sm', 'text-primary-500');
                btn.classList.add('text-gray-500', 'hover:text-gray-900', 'dark:hover:text-gray-100');
            }
        }
    });
}
setThemeMode(localStorage.themeMode || 'system');
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (localStorage.themeMode === 'system') setThemeMode('system');
});

        // 1. UI Modals
        const modal = document.getElementById('settingsModal');
        function openSettings() { modal.classList.remove('hidden'); }
        function closeSettings() { modal.classList.add('hidden'); }
        function toggleRemote() { 
            const isLocal = document.getElementById('mode').value === 'local';
            document.getElementById('remoteFields').classList.toggle('hidden', isLocal); 
        }

        // 2. NEW CLOCK LOGIC (Milliseconds & Live GPS Ticking)
        let baseGpsTimeMs = null;
        let fetchLocalTimeMs = null;

// Helper function for Local Time
        function formatTimeWithMs(date) {
            const dateStr = date.toLocaleDateString();
            let hours = date.getHours();
            const ampm = hours >= 12 ? 'PM' : 'AM';
            hours = hours % 12;
            hours = hours ? hours : 12; 
            const mins = date.getMinutes().toString().padStart(2, '0');
            const secs = date.getSeconds().toString().padStart(2, '0');
            const ms = date.getMilliseconds().toString().padStart(3, '0');
            return `${dateStr}, ${hours}:${mins}:${secs}.${ms} ${ampm}`;
        }

        // Helper function for strict UTC/GMT Satellite Time
        function formatUTCWithMs(date) {
            const dateStr = date.getUTCFullYear() + "-" + (date.getUTCMonth()+1).toString().padStart(2,'0') + "-" + date.getUTCDate().toString().padStart(2,'0');
            const hours = date.getUTCHours().toString().padStart(2, '0');
            const mins = date.getUTCMinutes().toString().padStart(2, '0');
            const secs = date.getUTCSeconds().toString().padStart(2, '0');
            const ms = date.getUTCMilliseconds().toString().padStart(3, '0');
            return `${dateStr}, ${hours}:${mins}:${secs}.${ms} UTC`;
        }

        function updateClocks() {
            const localNow = new Date();
            
            // Render Local Time
            document.getElementById('localTimeDisplay').innerText = formatTimeWithMs(localNow);

            // Render Ticking GPS Time (if we have a lock)
            if (baseGpsTimeMs !== null) {
                // Calculate elapsed time to push the clock forward
                const elapsed = localNow.getTime() - fetchLocalTimeMs;
                const tickingGpsTime = new Date(baseGpsTimeMs + elapsed);
                
                // Display in strict UTC format
                document.getElementById('gpsTimeDisplay').innerText = formatUTCWithMs(tickingGpsTime);
            }
        }        
        // Run the clock updater every 40ms to make the milliseconds tick rapidly and smoothly
        setInterval(updateClocks, 40);

        // 3. Configuration Setup
async function loadUI() {
    try {
        const res = await fetch('/api/config');
        const conf = await res.json();
        document.getElementById('mode').value = conf.mode || 'local';
        document.getElementById('host').value = conf.host || '';
        document.getElementById('user').value = conf.user || '';
        if(document.getElementById('enable_monitor')) {
            document.getElementById('enable_monitor').checked = conf.enable_monitor || false;
        }

        const monitorContainer = document.getElementById('resourceMonitor');
        const offsetCard = document.getElementById('timeOffsetCard');
        const connCard = document.getElementById('connModeCard');
        
        if (conf.enable_monitor && monitorContainer) {
            monitorContainer.classList.remove('hidden');
            if(offsetCard) { offsetCard.classList.remove('lg:col-span-10'); offsetCard.classList.add('lg:col-span-9'); }
            if(connCard) { connCard.classList.remove('lg:col-span-10'); connCard.classList.add('lg:col-span-5'); }
            fetchMetrics(); // Initial fetch
        } else if (monitorContainer) {
            monitorContainer.classList.add('hidden');
            if(offsetCard) { offsetCard.classList.remove('lg:col-span-9'); offsetCard.classList.add('lg:col-span-10'); }
            if(connCard) { connCard.classList.remove('lg:col-span-5'); connCard.classList.add('lg:col-span-10'); }
        }
        
        // Show asterisks if a key is saved, otherwise leave blank
        document.getElementById('ssh_key').value = conf.ssh_key ? '********' : '';
        
        const modeText = conf.mode === 'local' ? 'Local System (Docker Host)' : `SSH Remote: ${conf.host}`;
        document.getElementById('connMode').innerText = modeText;
        toggleRemote();
    } catch (e) { console.error("Config load error", e); }
}

// Replace your existing configForm submit listener with this:
document.getElementById('configForm').addEventListener('submit', async (e) => {
    // 1. Stop the browser from reloading the page!
    e.preventDefault();
    
    try {
        // 2. Safely check if the SSH Key box exists in the HTML
        const sshKeyEl = document.getElementById('ssh_key');
        let sshKeyVal = sshKeyEl ? sshKeyEl.value : '';
        if (sshKeyVal === '********') sshKeyVal = '';

        const payload = {
            mode: document.getElementById('mode').value,
            host: document.getElementById('host').value,
            user: document.getElementById('user').value,
            password: document.getElementById('password').value,
            ssh_key: sshKeyVal,
            enable_monitor: document.getElementById('enable_monitor') ? document.getElementById('enable_monitor').checked : false
        };
        
        // 3. Send to Python
        const res = await fetch('/api/config', {
            method: 'POST', 
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(payload)
        });
        
        if (!res.ok) throw new Error("Server rejected the save request.");
        
        closeSettings(); 
        loadUI(); 
        fetchNTP(); 
        fetchGPS();
        
    } catch (err) {
        console.error(err);
        alert("Configuration failed to save! Check the console for errors.");
    }
});

        // 4. NTP Data Polling (2 Seconds) & System Offset Chart (5 Second Samples)
        const CHART_WINDOW_MS = 2 * 60 * 1000;
        const CHART_SAMPLE_MS = 5000;
        const CHART_STORAGE_KEY = 'offsetSamples';

        function loadOffsetSamples() {
            try {
                const stored = JSON.parse(localStorage.getItem(CHART_STORAGE_KEY) || '[]');
                const cutoff = Date.now() - CHART_WINDOW_MS;
                return Array.isArray(stored) ? stored.filter(s => s && s.t >= cutoff) : [];
            } catch (e) {
                return [];
            }
        }

        const heartbeatState = {
            mode: localStorage.offsetDisplayMode || 'analog',
            connected: false,
            hasData: false,
            signedOffset: null,
            offsetText: 'Loading...',
            color: '#22c55e',
            samples: loadOffsetSamples()
        };

        // Seconds; positive when the local clock is fast of NTP time, negative when slow.
        function parseSignedOffset(offsetStr) {
            if (!offsetStr || typeof offsetStr !== 'string') return null;
            const match = offsetStr.match(/([+-]?\d+(?:\.\d+)?)\s*seconds?/i);
            if (!match) return null;
            const magnitude = Math.abs(parseFloat(match[1]));
            if (/\bslow\b/i.test(offsetStr)) return -magnitude;
            if (/\bfast\b/i.test(offsetStr)) return magnitude;
            return parseFloat(match[1]);
        }

        function setOffsetDisplayMode(mode) {
            const normalized = mode === 'digital' ? 'digital' : 'analog';
            heartbeatState.mode = normalized;
            localStorage.offsetDisplayMode = normalized;

            const digitalEl = document.getElementById('sysOffsetDigital');
            const analogEl = document.getElementById('sysOffsetAnalog');
            const btnAnalog = document.getElementById('offsetModeAnalog');
            const btnDigital = document.getElementById('offsetModeDigital');

            if (digitalEl && analogEl) {
                digitalEl.classList.toggle('hidden', normalized !== 'digital');
                analogEl.classList.toggle('hidden', normalized !== 'analog');
            }

            const activeClasses = ['bg-white', 'dark:bg-gray-800', 'shadow-sm', 'text-primary-500'];
            const inactiveClasses = ['text-gray-500', 'hover:text-gray-900', 'dark:hover:text-gray-100'];

            if (btnAnalog && btnDigital) {
                if (normalized === 'analog') {
                    btnAnalog.classList.add(...activeClasses);
                    btnAnalog.classList.remove(...inactiveClasses);
                    btnDigital.classList.remove(...activeClasses);
                    btnDigital.classList.add(...inactiveClasses);
                    drawOffsetChart();
                } else {
                    btnDigital.classList.add(...activeClasses);
                    btnDigital.classList.remove(...inactiveClasses);
                    btnAnalog.classList.remove(...activeClasses);
                    btnAnalog.classList.add(...inactiveClasses);
                }
            }
        }

        // Rolling chart: one point per 5 s sample over the last 2 minutes, y-range fits visible values.
        // Points above the zero line are fast of NTP time, points below are slow.
        function drawOffsetChart() {
            if (heartbeatState.mode !== 'analog') return;

            const canvas = document.getElementById('heartbeatCanvas');
            if (!canvas) return;

            const rect = canvas.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) return;

            const dpr = window.devicePixelRatio || 1;
            const w = Math.round(rect.width * dpr);
            const h = Math.round(rect.height * dpr);
            if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w;
                canvas.height = h;
            }

            const ctx = canvas.getContext('2d');
            ctx.clearRect(0, 0, w, h);

            const start = Date.now() - CHART_WINDOW_MS;
            const xOf = t => ((t - start) / CHART_WINDOW_MS) * w;
            const visible = heartbeatState.samples.filter(s => s.t >= start);
            const points = visible.filter(s => s.v !== null);
            const values = points.map(s => s.v);
            let lo = values.length ? Math.min(...values) : -1e-7;
            let hi = values.length ? Math.max(...values) : 1e-7;
            const pad = Math.max(hi - lo, 1e-7) * 0.15;
            lo -= pad;
            hi += pad;
            const yOf = v => h - ((v - lo) / (hi - lo)) * h;

            // Zero line, drawn only when zero is inside the visible range
            if (lo < 0 && hi > 0) {
                ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
                ctx.lineWidth = Math.max(1, dpr);
                ctx.beginPath();
                ctx.moveTo(0, yOf(0));
                ctx.lineTo(w, yOf(0));
                ctx.stroke();
            }

            // Connected trace; a null sample breaks the line
            ctx.strokeStyle = heartbeatState.color;
            ctx.lineWidth = Math.max(1.5, 1.5 * dpr);
            ctx.lineJoin = 'round';
            ctx.beginPath();
            let penDown = false;
            for (const s of visible) {
                if (s.v === null) {
                    penDown = false;
                    continue;
                }
                if (penDown) ctx.lineTo(xOf(s.t), yOf(s.v));
                else ctx.moveTo(xOf(s.t), yOf(s.v));
                penDown = true;
            }
            ctx.stroke();

            // One dot per sample
            ctx.fillStyle = heartbeatState.color;
            for (const s of points) {
                ctx.beginPath();
                ctx.arc(xOf(s.t), yOf(s.v), 2.2 * dpr, 0, Math.PI * 2);
                ctx.fill();
            }

            ctx.fillStyle = 'rgba(148, 163, 184, 0.85)';
            ctx.font = `${Math.round(10 * dpr)}px monospace`;
            ctx.fillText(formatOffset(hi), 6 * dpr, 12 * dpr);
            ctx.fillText(formatOffset(lo), 6 * dpr, h - 4 * dpr);

            if (!heartbeatState.connected && heartbeatState.hasData) {
                ctx.fillStyle = 'rgba(239, 68, 68, 0.85)';
                ctx.font = `bold ${Math.round(10 * dpr)}px monospace`;
                ctx.fillText('NO SIGNAL', w - 90 * dpr, 12 * dpr);
            }
        }

        // Seconds to a signed label: µs below 1 ms, ms otherwise.
        function formatOffset(seconds) {
            const sign = seconds > 0 ? '+' : '';
            return Math.abs(seconds) < 1e-3
                ? `${sign}${(seconds * 1e6).toFixed(2)} µs`
                : `${sign}${(seconds * 1e3).toFixed(2)} ms`;
        }

        // Every 5 seconds, record the latest signed offset (null when disconnected) and keep 2 minutes.
        function sampleOffset() {
            const now = Date.now();
            const value = heartbeatState.connected ? heartbeatState.signedOffset : null;
            heartbeatState.samples.push({ t: now, v: value });
            const cutoff = now - CHART_WINDOW_MS;
            heartbeatState.samples = heartbeatState.samples.filter(s => s.t >= cutoff);
            try {
                localStorage.setItem(CHART_STORAGE_KEY, JSON.stringify(heartbeatState.samples));
            } catch (e) {
                // Storage full or disabled; the chart still works without persistence.
            }
            drawOffsetChart();
        }

        window.addEventListener('resize', drawOffsetChart);
        setInterval(sampleOffset, CHART_SAMPLE_MS);
        setInterval(drawOffsetChart, 1000);
        setOffsetDisplayMode(heartbeatState.mode);

        async function fetchNTP() {
            try {
                const res = await fetch('/api/ntp', { cache: 'no-store' });
                const d = await res.json();
                
                const offsetEl = document.getElementById('sysOffset');
                const analogEl = document.getElementById('sysOffsetAnalog');
                if(d.error) {
                    offsetEl.innerText = "Disconnected / Error";
                    offsetEl.className = "text-xl font-mono font-bold text-red-500";
                    heartbeatState.connected = false;
                    heartbeatState.hasData = true;
                    heartbeatState.offsetText = "Disconnected / Error";
                    if (analogEl) analogEl.title = heartbeatState.offsetText;
                    document.getElementById('ntpTableBody').innerHTML = `<tr><td colspan="7" class="p-4 text-red-500 whitespace-pre-wrap">${d.error}</td></tr>`;
                    return;
                }
                
                const signedOffset = parseSignedOffset(d.offset);
                offsetEl.innerText = d.offset || 'Waiting for sync...';
                offsetEl.className = "text-xl font-mono font-bold text-green-500";
                heartbeatState.connected = signedOffset !== null;
                heartbeatState.hasData = true;
                heartbeatState.offsetText = d.offset || 'Waiting for sync...';
                heartbeatState.signedOffset = signedOffset;
                const magnitude = Math.abs(signedOffset ?? 0);
                heartbeatState.color = magnitude > 0.05 ? '#ef4444' : (magnitude > 0.001 ? '#f59e0b' : '#22c55e');
                if (analogEl) analogEl.title = heartbeatState.offsetText;
                
                document.getElementById('ntpTableBody').innerHTML = (d.sources ||[]).map(s => {
                    const isFocus = s.name.includes('PPS') || s.name.includes('GPS') || s.state.includes('*');
                    const rowCls = isFocus ? 'text-primary-600 dark:text-primary-400 font-bold bg-primary-50/10 dark:bg-primary-900/10' : '';
                    return `<tr class="${rowCls} border-b dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors">
                        <td class="p-4">${s.state}</td><td class="p-4">${s.name}</td>
                        <td class="p-4">${s.stratum}</td><td class="p-4">${s.poll}</td>
                        <td class="p-4">${s.reach}</td><td class="p-4">${s.lastrx}</td>
                        <td class="p-4">${s.last_sample}</td>
                    </tr>`;
                }).join('');
            } catch(e) {
                console.error("NTP Fetch Failed", e);
                heartbeatState.connected = false;
                heartbeatState.hasData = true;
                heartbeatState.offsetText = "Disconnected / Error";
            }
        }

        // 5. GPS Data Polling (30 Seconds) & Skyplot Rendering
        let sweepTimer = 30;
        async function fetchGPS() {
            try {
                const res = await fetch('/api/gps', { cache: 'no-store' });
                const d = await res.json();
                const satTableBody = document.getElementById('satTableBody');
                const satCountEl = document.getElementById('satCount');

                if (d.error) {
                    baseGpsTimeMs = null;
                    document.getElementById('gpsTimeDisplay').innerText = d.gps_time || 'GPS unavailable';
                    document.getElementById('satellitesLayer').innerHTML = '';
                    // Render error as plain text to avoid HTML/script injection
                    satTableBody.innerHTML = '';
                    const errorRow = document.createElement('tr');
                    const errorCell = document.createElement('td');
                    errorCell.colSpan = 5;
                    errorCell.className = 'p-4 text-red-500 whitespace-pre-wrap';
                    errorCell.textContent = d.error;
                    errorRow.appendChild(errorCell);
                    satTableBody.appendChild(errorRow);
                    satCountEl.innerText = 'Unavailable';
                    sweepTimer = 30;
                    return;
                }
                
                // --- CAPTURE THE RAW GPS TIME FOR THE LIVE TICKER ---
                if (d.gps_time && d.gps_time.includes('T')) {
                    const parsed = new Date(d.gps_time);
                    if (!isNaN(parsed)) {
                        baseGpsTimeMs = parsed.getTime();
                        fetchLocalTimeMs = Date.now();
                    }
                } else {
                    baseGpsTimeMs = null;
                    document.getElementById('gpsTimeDisplay').innerText = d.gps_time || 'Waiting for lock...';
                }

                let sats = d.satellites ||[];
                
                let lockedCount = 0;
                let svgContent = '';
                let tableHtml = '';

                for (let i = 0; i < sats.length; i++) {
                    let sat = sats[i];
                    if (sat.used) lockedCount++;

                    let r = 100 * (90 - sat.el) / 90;
                    let azRad = sat.az * (Math.PI / 180);
                    let x = 100 + r * Math.sin(azRad);
                    let y = 100 - r * Math.cos(azRad);
                    let color = sat.used ? '#4ade80' : '#f87171';
                    
                    if (sat.used) {
                        svgContent += `<circle cx="${x}" cy="${y}" r="4" fill="${color}" class="ping-slow" style="transform-origin: ${x}px ${y}px"></circle>`;
                    }
                    svgContent += `<circle cx="${x}" cy="${y}" r="3.5" fill="${color}"></circle>`;
                    svgContent += `<text x="${x+5}" y="${y+3}" font-size="7" font-weight="bold" fill="#ffffff">${sat.PRN}</text>`;

                    let badge = sat.used ? '<span class="text-green-500 font-bold">Locked</span>' : '<span class="text-gray-500">Visible</span>';
                    tableHtml += `<tr class="border-b dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors">
                        <td class="p-4 font-bold">PRN ${sat.PRN}</td>
                        <td class="p-4">${sat.el}°</td>
                        <td class="p-4">${sat.az}°</td>
                        <td class="p-4">${sat.ss ? sat.ss : 0} dB</td>
                        <td class="p-4">${badge}</td>
                    </tr>`;
                }

                document.getElementById('satellitesLayer').innerHTML = svgContent;
                satTableBody.innerHTML = tableHtml;
                satCountEl.innerText = lockedCount + ' Locked';
                sweepTimer = 30;
                
            } catch(e) {
                console.error("GPS Fetch Failed", e);
                baseGpsTimeMs = null;
                document.getElementById('gpsTimeDisplay').innerText = 'GPS unavailable';
                document.getElementById('satellitesLayer').innerHTML = '';
                document.getElementById('satTableBody').innerHTML = '<tr><td colspan="5" class="p-4 text-red-500">Failed to communicate with API.</td></tr>';
                document.getElementById('satCount').innerText = 'Unavailable';
            }
        }

// --- NTP Clients Logic & Sorting ---
const clientsModal = document.getElementById('clientsModal');
let clientsData =[];

function openClientsModal() { 
    clientsModal.classList.remove('hidden'); 
    fetchClients(); // Immediately load data when opened
}

function closeClientsModal() { 
    clientsModal.classList.add('hidden'); 
}

async function fetchClients() {
    const tbody = document.getElementById('clientsTableBody');
    tbody.innerHTML = '<tr><td colspan="4" class="p-4 text-center text-gray-500 animate-pulse">Fetching clients...</td></tr>';
    
    try {
        const res = await fetch('/api/clients');
        const d = await res.json();
        
        if (d.error) {
            tbody.innerHTML = `<tr><td colspan="4" class="p-4 text-red-500 whitespace-pre-wrap">${d.error}</td></tr>`;
            return;
        }
        
        clientsData = d.clients ||[];
        renderClientsTable();
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="4" class="p-4 text-red-500">Failed to communicate with API.</td></tr>`;
        console.error("Clients Fetch Failed", e);
    }
}

// Helper to convert IPs to proper integers so "10.0.0.2" comes before "10.0.0.10"
function ipToInt(ip) {
    return ip.split('.').reduce((acc, octet) => (acc << 8) + parseInt(octet, 10), 0) >>> 0;
}

// Helper to convert Chrony's weird time formats ("45", "2m", "10h", "10d") into raw seconds for sorting
function parseLastSeen(val) {
    if (!val || val === '-') return Infinity;
    let num = parseFloat(val);
    if (val.includes('s')) return num;
    if (val.includes('m')) return num * 60;
    if (val.includes('h')) return num * 3600;
    if (val.includes('d')) return num * 86400;
    if (val.includes('y')) return num * 31536000;
    return num; 
}

function renderClientsTable() {
    const tbody = document.getElementById('clientsTableBody');
    const sortMode = document.getElementById('clientSort').value;
    
    if (clientsData.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="p-4 text-center text-gray-500">No active clients found.</td></tr>';
        return;
    }

    // Sort the Array based on User Selection
    let sortedData = [...clientsData];
    sortedData.sort((a, b) => {
        if (sortMode === 'hits_desc') {
            return parseInt(b.ntp_hits) - parseInt(a.ntp_hits);
        } else if (sortMode === 'ip_asc') {
            if (a.ip.includes('.') && b.ip.includes('.')) {
                return ipToInt(a.ip) - ipToInt(b.ip); // Standard IPv4 Sort
            }
            return a.ip.localeCompare(b.ip); // Fallback for IPv6 / Hostnames
        } else if (sortMode === 'recent') {
            return parseLastSeen(a.last_seen) - parseLastSeen(b.last_seen);
        }
        return 0;
    });

    // Inject the sorted data using the standard primary Tailwind classes
    tbody.innerHTML = sortedData.map(c => `
        <tr class="border-b dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors">
            <td class="p-4 font-bold text-primary-600 dark:text-primary-400">${c.ip}</td>
            <td class="p-4">${c.ntp_hits}</td>
            <td class="p-4">${c.ntp_drops}</td>
            <td class="p-4">${c.last_seen}</td>
        </tr>
    `).join('');
}

        // 6. Visual Sweep Progress Bar logic (Updates every 1s)
        setInterval(() => {
            sweepTimer--;
            if (sweepTimer < 0) sweepTimer = 0;
            document.getElementById('sweepBar').style.width = ((sweepTimer / 30) * 100) + '%';
        }, 1000);

        // 7. Initialize
        let ntpIntervalId = null;
        let gpsIntervalId = null;

        function startPolling() {
            if (ntpIntervalId === null) {
                ntpIntervalId = setInterval(fetchNTP, 2000);
            }
            if (gpsIntervalId === null) {
                gpsIntervalId = setInterval(fetchGPS, 30000);
            }
        }

        let lastRefreshTime = 0;
        const REFRESH_DEBOUNCE_MS = 1000;

        function refreshNow() {
            const now = Date.now();
            if (now - lastRefreshTime < REFRESH_DEBOUNCE_MS) return;
            lastRefreshTime = now;
            fetchNTP();
            fetchGPS();
            checkForUpdates();
        }

        loadUI();
        refreshNow();
        startPolling();

        // Force fresh data when the tab becomes active again.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                refreshNow();
                startPolling();
            }
        });

        window.addEventListener('focus', refreshNow);
        window.addEventListener('pageshow', (event) => {
            if (event.persisted) {
                refreshNow();
            }
        });
        window.addEventListener('online', refreshNow);
       
        // 9. Register PWA Service Worker
        if ('serviceWorker' in navigator) {
            window.addEventListener('load', () => {
                // Capture whether a controller already exists before registering,
                // so controllerchange only triggers a reload when upgrading (not on first install).
                const hadController = !!navigator.serviceWorker.controller;

                let isRefreshing = false;
                navigator.serviceWorker.addEventListener('controllerchange', () => {
                    if (isRefreshing || !hadController) {
                        return;
                    }
                    isRefreshing = true;
                    window.location.reload();
                });

                navigator.serviceWorker.register('/sw.js')
                    .then(reg => {
                        console.log('PWA Service Worker Registered!', reg.scope);

                        if (reg.waiting) {
                            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                        }

                        reg.addEventListener('updatefound', () => {
                            const newWorker = reg.installing;
                            if (!newWorker) {
                                return;
                            }

                            newWorker.addEventListener('statechange', () => {
                                if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                                    newWorker.postMessage({ type: 'SKIP_WAITING' });
                                }
                            });
                        });
                    })
                    .catch(err => console.error('PWA Registration Failed!', err));
            });
        }

// --- 10. Theme Dropdown Logic ---
const themesList =[
    { id: 'blue', name: 'Default Blue', color: '#3b82f6' },
    { id: 'emerald', name: 'Emerald Green', color: '#10b981' },
    { id: 'rose', name: 'Rose Red', color: '#f43f5e' },
    { id: 'orange', name: 'Sunset Orange', color: '#f97316' },
    { id: 'amber', name: 'Amber Yellow', color: '#f59e0b' },
    { id: 'violet', name: 'Violet Purple', color: '#8b5cf6' },
    { id: 'midnight', name: 'Midnight Black', color: '#64748b' },
    { id: 'cyan', name: 'Cyan', color: '#06b6d4' },
    { id: 'fuchsia', name: 'Fuchsia', color: '#d946ef' },
    { id: 'lime', name: 'Lime', color: '#84cc16' },
    { id: 'indigo', name: 'Indigo', color: '#6366f1' },
    { id: 'teal', name: 'Teal', color: '#14b8a6' }
];

function renderThemeMenu() {
    const menu = document.getElementById('themeMenu');
    const currentTheme = localStorage.themeColor || 'blue';
    
    // Build the dropdown list (matches the screenshot style)
    menu.innerHTML = themesList.map(t => {
        const isSelected = t.id === currentTheme;
        return `
        <button onclick="applyColorPalette('${t.id}')" class="w-full text-left px-4 py-2.5 flex items-center gap-3 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors ${isSelected ? 'bg-gray-50 dark:bg-gray-800/50' : ''}">
            <span class="w-3 h-3 rounded-full" style="background-color: ${t.color}"></span>
            <span class="flex-1 text-gray-700 dark:text-gray-200">${t.name}</span>
            ${isSelected ? '<svg class="w-4 h-4 text-gray-500 dark:text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>' : ''}
        </button>
        `;
    }).join('');
}

function toggleThemeMenu(event) {
    if(event) event.stopPropagation();
    const menu = document.getElementById('themeMenu');
    menu.classList.toggle('hidden');
    if(!menu.classList.contains('hidden')) {
        renderThemeMenu();
    }
}

// Close the dropdown when clicking anywhere else on the screen
document.addEventListener('click', (event) => {
    const wrapper = document.getElementById('themeDropdownWrapper');
    const menu = document.getElementById('themeMenu');
    if (wrapper && !wrapper.contains(event.target)) {
        menu.classList.add('hidden');
    }
});

function applyColorPalette(colorId) {
    localStorage.themeColor = colorId;
    document.documentElement.setAttribute('data-theme', colorId);
    
    // Update the PWA theme-color meta tag instantly
    const themeColorMeta = document.querySelector('meta[name="theme-color"]');
    const activeTheme = themesList.find(t => t.id === colorId);
    if (themeColorMeta && activeTheme) {
        themeColorMeta.setAttribute("content", activeTheme.color);
    }
    
    renderThemeMenu(); // Re-render to move the checkmark
}

// Initialize on page load
applyColorPalette(localStorage.themeColor || 'blue');

// --- Docker Hub Update Checker (via backend) ---
async function checkForUpdates() {
    try {
        const badge = document.getElementById('updateBadge');
        const versionDisplay = document.getElementById('versionDisplay');
        const res = await fetch('/api/update');
        if (res.ok) {
            const data = await res.json();
            
            // --- Auto-Refresh Logic on Backend Update ---
            // Check if the backend API reports a newer currently running version than our UI is presenting.
            const uiVersion = versionDisplay ? versionDisplay.innerText.trim() : '';
            if (data.current && uiVersion && uiVersion.startsWith('v') && uiVersion !== data.current) {
                console.log(`Backend upgraded (${data.current}) while UI was showing ${uiVersion}. Forcing reload...`);
                // Clear any Service Worker caches so we get the fresh CSS/JS on reload
                if ('caches' in window) {
                    try {
                        const keys = await caches.keys();
                        await Promise.all(keys.map(k => caches.delete(k)));
                    } catch(err) {} 
                }
                // Unregister workers to force a clean slate
                if ('serviceWorker' in navigator) {
                    const regs = await navigator.serviceWorker.getRegistrations();
                    for(let reg of regs) await reg.unregister();
                }
                window.location.reload(true);
                return;
            }

            if (data.update && data.latest) {
                badge.innerText = `Update Available: v${data.latest}`;
                badge.classList.remove('hidden');
                badge.href = `https://hub.docker.com/r/nighthawkatl/ntp-dashboard/tags`;
            } else {
                badge.classList.add('hidden');
            }
            if (data.latest && versionDisplay) {
                versionDisplay.title = `Latest: ${data.latest}`;
            }
        } else {
            badge.classList.add('hidden');
        }
    } catch (e) {
        // Hide badge if offline or error
        const badge = document.getElementById('updateBadge');
        if (badge) badge.classList.add('hidden');
    }
}
checkForUpdates(); // Run once when the dashboard loads

// 5. Hardware Resource Metrics Polling
async function fetchMetrics() {
    try {
        const res = await fetch('/api/system_metrics');
        if (!res.ok) {
            document.getElementById('resourceStatus').className = 'w-3 h-3 rounded-full bg-red-500 animate-pulse';
            throw new Error('Metrics fetch rejected');
        }
        const data = await res.json();
        if(data.error) throw new Error(data.error);
        
        document.getElementById('cpuUsageText').innerText = data.cpu_percent + '%';
        document.getElementById('ramUsageText').innerText = data.ram_used_mb + ' / ' + data.ram_total_mb + ' MB (' + data.ram_percent + '%)';
        document.getElementById('cpuTempText').innerText = data.temperature_c !== 'N/A' ? data.temperature_c + ' °C' : 'N/A';
        document.getElementById('resourceStatus').className = 'w-3 h-3 rounded-full bg-primary-500 animate-pulse shadow-[0_0_8px_rgba(var(--primary-500),0.8)]';

    } catch (e) {
        console.error('Resource monitor error:', e);
        document.getElementById('cpuUsageText').innerText = 'Error';
        document.getElementById('ramUsageText').innerText = 'Error';
        document.getElementById('cpuTempText').innerText = 'Error';
        document.getElementById('resourceStatus').className = 'w-3 h-3 rounded-full bg-red-500 animate-pulse';
    }
}
setInterval(() => {
    const monitorContainer = document.getElementById('resourceMonitor');
    if(monitorContainer && !monitorContainer.classList.contains('hidden')) {
        fetchMetrics();
    }
}, 5000);
