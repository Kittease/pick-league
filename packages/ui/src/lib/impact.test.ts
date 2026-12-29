import { describe, expect, test } from 'bun:test';
import {
  averageAxes,
  axesText,
  axisDifferences,
  type ImpactAxes,
  impactTone,
  impactToneClass,
  ordinal,
  profileSentence,
  radarPoint,
  radarPolygon,
} from './impact.ts';

const axes = (over: Partial<ImpactAxes> = {}): ImpactAxes => ({
  fighting: 50,
  farming: 50,
  early: 50,
  vision: 50,
  objectives: 50,
  ...over,
});

test('tones change at 40, 55 and 70', () => {
  expect([39.9, 40, 54.9, 55, 69.9, 70].map(impactTone)).toEqual([
    'low',
    'plain',
    'plain',
    'good',
    'good',
    'great',
  ]);
  // Shown as 70, coloured as 70.
  expect(impactToneClass(69.9)).toBe(impactToneClass(70));
});

test('ordinals', () => {
  expect([1, 2, 3, 4, 10, 11, 21].map(ordinal)).toEqual([
    '1st',
    '2nd',
    '3rd',
    '4th',
    '10th',
    '11th',
    '21st',
  ]);
});

test('averages each axis; none without games', () => {
  expect(averageAxes([axes({ vision: 20 }), axes({ vision: 50 })])).toEqual(axes({ vision: 35 }));
  expect(averageAxes([])).toBeNull();
});

test('a difference is the one between the whole numbers shown', () => {
  expect(axisDifferences(axes({ farming: 62.4 }), axes({ farming: 50.6 })).farming).toBe(11);
});

describe('the sentence of a profile', () => {
  test('the strongest axis and the one to work on', () => {
    expect(profileSentence(axes({ farming: 61, fighting: 55, vision: 41 }), axes())).toBe(
      'Strongest: Farming (+11). To work on: Vision (−9).',
    );
  });
  test('only the part beyond a few points', () => {
    expect(profileSentence(axes({ early: 54, vision: 47 }), axes())).toBe(
      'Strongest: Early game (+4).',
    );
    expect(profileSentence(axes({ early: 53, vision: 46 }), axes())).toBe(
      'To work on: Vision (−4).',
    );
  });
  test('nothing when every axis is even', () => {
    expect(profileSentence(axes({ early: 53, vision: 47 }), axes())).toBeNull();
  });
  test('the highest and the lowest axis without a reference', () => {
    expect(profileSentence(axes({ objectives: 71.6, vision: 34 }), null)).toBe(
      'Highest: Objectives (72). Lowest: Vision (34).',
    );
  });
});

test('the drawing said in words', () => {
  expect(axesText(axes({ fighting: 77.6, vision: 0 }))).toBe(
    'Impact by axis: Fighting 78, Farming 50, Early game 50, Vision 0, Objectives 50',
  );
});

describe('the radar', () => {
  test('the first axis is straight up, 100 on the radius and 0 at the centre', () => {
    const top = radarPoint(0, 100, 74);
    expect(top.x).toBeCloseTo(0);
    expect(top.y).toBeCloseTo(-74);
    for (let i = 0; i < 5; i++) {
      const centre = radarPoint(i, 0, 74);
      expect(Math.hypot(centre.x, centre.y)).toBeCloseTo(0);
    }
  });

  test('five axes clockwise, 72° apart', () => {
    const degrees = [0, 1, 2, 3, 4].map((i) => {
      const { x, y } = radarPoint(i, 100, 1);
      return Math.round(((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360);
    });
    expect(degrees).toEqual([0, 72, 144, 216, 288]);
  });

  test('a polygon has one point per axis', () => {
    expect(radarPolygon(axes({ fighting: 100, farming: 0 }), 74)).toBe(
      '0,-74 0,0 21.7,29.9 -21.7,29.9 -35.2,-11.4',
    );
  });
});
