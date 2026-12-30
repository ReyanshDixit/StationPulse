import { api } from '../api.js';
import {
  escapeHtml,
  freshnessBadge,
  renderErrorBanner,
  renderLoading,
  stationStatusBadge,
  toast,
} from '../components.js';

export async function renderDriverView(container, ctx) {
  container.classList.add('app-main--narrow');
  container.innerHTML = renderLoading('Finding nearby stations with fresh charged packs…');

  let originId = ctx.selectedDriverStationId || 'STN-NCR-02';

  async function loadAndRender() {
    try {
      const [stations, altRes] = await Promise.all([
        api.getStations(),
        api.getAlternatives(originId),
      ]);
      const origin = stations.find((s) => s.id === originId) || stations[0];
      if (origin) {
        originId = origin.id;
        ctx.selectedDriverStationId = origin.id;
      }
      const alternatives = Array.isArray(altRes) ? altRes : altRes?.fresh_alternatives || altRes?.alternatives || [];
      const staleStations = Array.isArray(altRes) ? [] : altRes?.stale_stations || [];
      draw({ stations, origin, alternatives, staleStations });
    } catch (err) {
      container.innerHTML = renderErrorBanner(err, 'Unable to load nearby swap stations');
    }
  }

  function draw({ stations, origin, alternatives, staleStations = [] }) {
    const bays = origin?.bays || [];
    const unavailableBays = bays.filter((b) => ['UNAVAILABLE', 'LOCKED_SAFETY', 'DEGRADED'].includes(b.status));
    const hasSafetyLock = bays.some((b) => b.status === 'LOCKED_SAFETY');
    const originIsAffected = unavailableBays.length > 0 || origin?.status !== 'ONLINE';

    const bannerTone = hasSafetyLock ? 'banner--danger' : originIsAffected ? 'banner--amber' : 'banner--emerald';
    const bannerTitle = hasSafetyLock
      ? `${origin.name} is temporarily limited for safety`
      : originIsAffected
        ? `${origin.name} has reduced bay availability`
        : `${origin.name} is operating normally`;
    const bannerMsg = hasSafetyLock
      ? `Bays ${unavailableBays.map((b) => b.bay_code).join(', ')} are offline for a safety check. Please use a nearby station below with fresh battery data.`
      : originIsAffected
        ? `Bay${unavailableBays.length > 1 ? 's' : ''} ${unavailableBays.map((b) => b.bay_code).join(', ')} ${unavailableBays.length > 1 ? 'are' : 'is'} temporarily out of service. Wait times may be longer here.`
        : `All ${bays.length} swap bays appear available right now (${origin?.ready_batteries_count ?? 0} charged packs ready).`;

    const renderCard = (alt, idx, isStaleSection = false) => {
      const stId = alt.station_id || alt.id;
      const name = alt.name || alt.station_name || stId;
      const area = alt.area || '';
      const distKm = alt.distance_km ?? alt.distanceKm;
      const etaMin = alt.eta_minutes ?? alt.eta_min ?? alt.eta;
      const ready = alt.ready_batteries_count ?? alt.ready_packs ?? alt.available_packs ?? 0;
      const isFresh = alt.telemetry_fresh !== false && alt.is_fresh !== false;
      const ageMin = alt.telemetry_age_minutes ?? alt.age_minutes;
      const status = alt.status || 'ONLINE';
      const isTop = !isStaleSection && idx === 0 && isFresh && status === 'ONLINE';
      const reason =
        alt.reason ||
        alt.why ||
        (isFresh
          ? `${ready} fully charged packs verified fresh with reliable swap bays.`
          : 'Station data has not updated recently — confirm availability on arrival.');

      return `
        <article class="alt-card${isTop ? ' alt-card--recommended' : !isFresh || isStaleSection ? ' alt-card--stale' : ''}">
          <div class="alt-card__top">
            <div>
              <div class="row-gap">
                <span class="fw-700" style="font-size:16px;">${escapeHtml(name)}</span>
                ${isTop ? '<span class="badge badge--emerald">Best Match</span>' : ''}
              </div>
              <div class="text-xs muted" style="margin-top:2px;">${escapeHtml(area)}${area ? ' · ' : ''}<span class="mono">${escapeHtml(stId)}</span></div>
            </div>
            <div class="row-gap">
              ${stationStatusBadge(status)}
            </div>
          </div>

          <div class="alt-stats">
            <div>
              <div class="alt-stat__label">Distance</div>
              <div class="alt-stat__val">${distKm !== undefined && distKm !== null ? `${escapeHtml(Number(distKm).toFixed(1))} km` : '—'}</div>
            </div>
            <div>
              <div class="alt-stat__label">ETA</div>
              <div class="alt-stat__val">${etaMin !== undefined && etaMin !== null ? `${escapeHtml(Math.round(Number(etaMin)))} min` : '—'}</div>
            </div>
            <div>
              <div class="alt-stat__label">Ready Packs</div>
              <div class="alt-stat__val" style="color:${ready >= 4 ? 'var(--accent)' : 'var(--caution)'};">${escapeHtml(ready)}</div>
            </div>
          </div>

          <div class="row-between">
            ${freshnessBadge(isFresh, ageMin, isFresh ? 'FRESH DATA' : 'STALE — DO NOT RELY BLINDLY')}
            <span class="text-xs muted">SOC ≥ 80%</span>
          </div>

          <div class="text-sm secondary">
            <strong>Why this station:</strong> ${escapeHtml(reason)}
          </div>

          <div class="row-between">
            <span class="text-xs muted">Simulated reservation only</span>
            <button
              type="button"
              class="btn ${isTop ? 'btn--primary' : ''} btn--sm"
              data-reserve-station="${escapeHtml(name)}"
              data-reserve-fresh="${isFresh ? '1' : '0'}"
            >
              ${isFresh ? 'Reserve Swap Slot' : 'Reserve (Verify on Arrival)'}
            </button>
          </div>
        </article>
      `;
    };

    const altCardsHtml = alternatives.length
      ? alternatives.map((alt, idx) => renderCard(alt, idx, false)).join('')
      : `<div class="panel"><div class="empty-state">No fresh alternative stations currently meet ready-pack criteria.</div></div>`;

    const staleCardsHtml = staleStations.length
      ? `
        <div>
          <h2 class="subhead" style="margin-bottom:10px;color:var(--caution);">Excluded / Stale Data Stations (${staleStations.length})</h2>
          <div class="section-stack" style="gap:12px;">${staleStations.map((alt, idx) => renderCard(alt, idx, true)).join('')}</div>
        </div>
      `
      : '';

    container.innerHTML = `
      <div class="section-stack">
        <div class="page-header" style="margin-bottom:4px;">
          <div>
            <h1 class="page-title">Find a Ready Swap Station</h1>
            <p class="page-subtitle">Live simulated rerouting based on charged pack count and fresh station telemetry.</p>
          </div>
        </div>

        <section class="panel">
          <div class="panel-body stack-sm">
            <label class="form-label" for="driver-origin-select">Your Current / Target Station</label>
            <select class="select" id="driver-origin-select">
              ${stations
                .map(
                  (s) =>
                    `<option value="${escapeHtml(s.id)}"${s.id === originId ? ' selected' : ''}>${escapeHtml(s.name)} — ${escapeHtml(s.area || s.id)} (${escapeHtml(s.status)})</option>`
                )
                .join('')}
            </select>
          </div>
        </section>

        <div class="banner ${bannerTone}" role="status">
          <div class="banner__content">
            <div class="banner__title">${escapeHtml(bannerTitle)}</div>
            <div>${escapeHtml(bannerMsg)}</div>
          </div>
        </div>

        <div>
          <h2 class="subhead" style="margin-bottom:10px;">Fresh Simulated Alternatives (${alternatives.length})</h2>
          <div class="section-stack" style="gap:12px;">${altCardsHtml}</div>
        </div>

        ${staleCardsHtml}
      </div>
    `;

    container.querySelector('#driver-origin-select')?.addEventListener('change', (e) => {
      originId = e.target.value;
      ctx.selectedDriverStationId = originId;
      loadAndRender();
    });

    container.querySelectorAll('[data-reserve-station]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.getAttribute('data-reserve-station');
        const fresh = btn.getAttribute('data-reserve-fresh') === '1';
        toast(
          fresh
            ? `Simulated hold confirmed at ${name} for 15 minutes (no real battery reserved).`
            : `Simulated hold noted at ${name} — warning: station telemetry is stale, verify on arrival.`,
          { type: fresh ? 'success' : 'warn', durationMs: 5500 }
        );
      });
    });
  }

  await loadAndRender();
}
