import { formatNumber } from '../i18n/format';
import { currentLanguage } from '../i18n/locale';

/**
 * An amount of US dollars in the language in use ("$5", "$0.40", "5,00 USD"): the number of decimals is the caller's. English writes the sign
 * alone, as it is drawn ("en-GB" would say "US$"); Polish names the currency.
 */
export const usd = (dollars: number, min = 2, max = min) =>
  formatNumber(dollars, { style: 'currency', currency: 'USD', currencyDisplay: currentLanguage() === 'en' ? 'narrowSymbol' : 'symbol', minimumFractionDigits: min, maximumFractionDigits: max });
