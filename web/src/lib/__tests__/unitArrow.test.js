import { describe, it, expect } from 'vitest';
import {
  EXTENSION_NAME,
  ARROW_EXT_NAME_KEY,
  ARROW_EXT_META_KEY,
  readFieldUnitMetadata,
  readColumnUnitMetadata,
  formatUnitDisplay,
  defaultDisplayUnit,
  primaryDisplayUnits,
  nicheDisplayUnits,
  compatibleDisplayUnits,
} from '../unitArrow.js';

describe('unitArrow Arrow metadata extraction & formatting', () => {
  it('reads spec §5.1 ARROW:extension:name + ARROW:extension:metadata', () => {
    const field = {
      name: 'value',
      metadata: new Map([
        [ARROW_EXT_NAME_KEY, EXTENSION_NAME],
        [ARROW_EXT_META_KEY, JSON.stringify({ unit: 'kW', grammar: 1 })],
      ]),
    };
    expect(readFieldUnitMetadata(field)).toEqual({ unit: 'kW', grammar: 1 });
  });

  it('reads legacy single-key unitarrow.quantity.v1 metadata', () => {
    const field = {
      name: 'value',
      metadata: new Map([[EXTENSION_NAME, JSON.stringify({ unit: 'pu', grammar: 1 })]]),
    };
    expect(readFieldUnitMetadata(field)).toEqual({ unit: 'pu', grammar: 1 });
  });

  it('returns null for untagged columns', () => {
    const table = {
      schema: {
        fields: [
          { name: 'timestamp', metadata: new Map() },
          { name: 'value', metadata: new Map([['other', 'x']]) },
        ],
      },
    };
    expect(readColumnUnitMetadata(table, 'value')).toBeNull();
  });

  it('formats canonical UnitArrow strings into readable display labels', () => {
    expect(formatUnitDisplay('kW')).toBe('kW');
    expect(formatUnitDisplay('pu')).toBe('p.u.');
    expect(formatUnitDisplay('degree_Celsius')).toBe('°C');
    expect(formatUnitDisplay('W*m^-2')).toBe('W/m²');
    expect(formatUnitDisplay(null)).toBe('');
  });

  it('separates primary engineering units from niche household units and sets domain defaults', () => {
    expect(defaultDisplayUnit('MW')).toBe('GW');
    expect(defaultDisplayUnit('kW')).toBe('kW');
    expect(primaryDisplayUnits('MW')).toEqual(['MW', 'GW', 'TW']);
    expect(nicheDisplayUnits('MW')).toEqual(['kUS_household_power']);
    expect(primaryDisplayUnits('kW')).toEqual(['kW', 'MW', 'W']);
    expect(nicheDisplayUnits('kW')).toEqual(['US_household_power']);
  });

  it('returns compatible display-unit toggle groups', () => {
    expect(compatibleDisplayUnits('kW')).toEqual(['kW', 'MW', 'W', 'US_household_power']);
    expect(compatibleDisplayUnits('MW')).toEqual(['MW', 'GW', 'TW', 'kUS_household_power']);
    expect(compatibleDisplayUnits('MWh')).toEqual(['MWh', 'GWh', 'TWh', 'kUS_household_yr']);
    expect(compatibleDisplayUnits('degree_Celsius')).toEqual(['degree_Celsius', 'fahrenheit', 'K']);
    expect(compatibleDisplayUnits('pu')).toEqual([]);
  });
});
