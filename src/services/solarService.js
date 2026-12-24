import SunCalc from 'suncalc';

function getCoordinates() {
  const lat = Number.parseFloat(process.env.SITE_LAT || '48.6493');
  const lon = Number.parseFloat(process.env.SITE_LON || '-2.0257');
  return { lat, lon };
}

/**
 * Calcule les horaires solaires du jour et vérifie si l'accès est autorisé.
 * Si BYPASS_SOLAR_HOURS=true, l'accès est toujours autorisé en local.
 */
export function getSolarStatus(date = new Date()) {
  const { lat, lon } = getCoordinates();
  const times = SunCalc.getTimes(date, lat, lon);
  const bypass = process.env.BYPASS_SOLAR_HOURS === 'true';

  const sunrise = times.sunrise;
  const sunset = times.sunset;
  const withinSolarHours = date >= sunrise && date <= sunset;

  const timeZone = process.env.STATION_TIMEZONE || 'Europe/Paris';
  const formatTime = (d) =>
    d instanceof Date && !Number.isNaN(d.getTime())
      ? d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone })
      : '--:--';

  return {
    lat,
    lon,
    timeZone,
    sunrise: sunrise.toISOString(),
    sunset: sunset.toISOString(),
    sunriseFormatted: formatTime(sunrise),
    sunsetFormatted: formatTime(sunset),
    withinSolarHours,
    bypassed: bypass,
    allowed: bypass || withinSolarHours,
  };
}
