import SunCalc from 'suncalc';
import { getTideRecordsByDate } from '../db/database.js';

/**
 * Retourne les informations de marée pour une date donnée.
 * Utilise les données importées en base SQLite si disponibles,
 * sinon calcule une estimation basée sur le cycle lunaire.
 */
export function getTideInfo(date = new Date()) {
  const isoDate = date.toISOString().slice(0, 10);
  const stored = getTideRecordsByDate(isoDate);

  if (stored.length > 0) {
    const firstCoeff = stored.find((r) => r.coefficient != null)?.coefficient ?? 70;
    return {
      date: isoDate,
      source: 'database',
      coefficient: firstCoeff,
      events: stored.map((r) => ({
        time: r.tide_time,
        type: r.tide_type,
        heightMeters: r.height_meters,
      })),
      advisory:
        firstCoeff >= 95
          ? 'Coefficient élevé : prudence recommandée près des rochers.'
          : 'Conditions de marée normales.',
    };
  }

  // Estimation déterministe basée sur l'illumination / phase lunaire
  const moon = SunCalc.getMoonIllumination(date);
  // Coefficient estimé entre 30 (mortes-eaux) et 110 (vives-eaux)
  const springFactor = Math.abs(Math.cos(moon.phase * Math.PI * 2));
  const coefficient = Math.round(35 + springFactor * 75);

  // Décalage journalier moyen de la marée (~50 min/jour)
  const dayOfYear = Math.floor(
    (date - new Date(date.getFullYear(), 0, 0)) / (1000 * 60 * 60 * 24)
  );
  const shiftMinutes = (dayOfYear * 50) % 720;

  const formatMinutes = (totalMins) => {
    const m = ((totalMins % 1440) + 1440) % 1440;
    const hh = String(Math.floor(m / 60)).padStart(2, '0');
    const mm = String(m % 60).padStart(2, '0');
    return `${hh}:${mm}`;
  };

  const high1 = 360 + shiftMinutes; // ~06:00 + décalage
  const low1 = high1 + 372; // +6h12
  const high2 = low1 + 372;
  const low2 = high2 + 372;

  const events = [
    { time: formatMinutes(high1), type: 'high', heightMeters: Number((8.5 + springFactor * 3.5).toFixed(2)) },
    { time: formatMinutes(low1), type: 'low', heightMeters: Number((4.0 - springFactor * 2.5).toFixed(2)) },
    { time: formatMinutes(high2), type: 'high', heightMeters: Number((8.7 + springFactor * 3.5).toFixed(2)) },
    { time: formatMinutes(low2), type: 'low', heightMeters: Number((3.8 - springFactor * 2.5).toFixed(2)) },
  ].sort((a, b) => a.time.localeCompare(b.time));

  return {
    date: isoDate,
    source: 'estimated',
    coefficient,
    events,
    advisory:
      coefficient >= 95
        ? 'Coefficient élevé (vives-eaux) : vigilance accrue requise.'
        : 'Conditions de marée favorables.',
  };
}
