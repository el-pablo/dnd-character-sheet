// CharacterSheet smoke tests — the sheet mounts, renders the header
// + all six tabs (one visible), and tab switching works. Uses the real
// engine singleton (seeded directly; no init(), so no network).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { engine } from '../state/store.js';
import { ModalProvider } from '../components/Modal.jsx';
import CharacterSheet from '../components/CharacterSheet.jsx';
import { newCharacter } from '../lib/characters.js';

function seedSheet() {
  const a = newCharacter('Alice');
  a.id = 'c-alice';
  a.level = 5;
  a.race = 'Elf';
  a.className = 'Ranger';
  a.hp = { current: 28, max: 38, temp: 0 };
  a.ac = 15;
  a.abilities = { str: 12, dex: 16, con: 14, int: 10, wis: 14, cha: 8 };
  a.attacks = [{ id: 'atk-1', name: 'Longbow', bonus: 6, damage: '1d8+3', damageType: 'Piercing', notes: '' }];
  a.spells = [{ id: 'sp-1', name: 'Hunter\'s Mark', level: 1, prepared: true, notes: '' }];
  a.spellSlots = { 1: { max: 4, used: 1 }, 2: { max: 0, used: 0 }, 3: { max: 0, used: 0 }, 4: { max: 0, used: 0 }, 5: { max: 0, used: 0 }, 6: { max: 0, used: 0 }, 7: { max: 0, used: 0 }, 8: { max: 0, used: 0 }, 9: { max: 0, used: 0 } };
  a.inventory = [{ id: 'inv-1', name: 'Rope', qty: 1, weight: 5 }];
  a.limitedFeatures = [{ id: 'lf-1', name: 'Second Wind', max: 1, used: 0, recharge: 'short', description: '' }];
  a.diceLog = [{ uid: 'l-1', t: '10:00', label: 'Dexterity check', total: 19, detail: 'd20 16 + 3 Dex = 19', kind: '' }];
  engine.party.characters = [a];
  engine.ui.partyLoadState = 'ready';
  engine.partyInitDone = true;
  engine.rollsInitDone = true;
  engine.rolls = { hidden: false, entries: [] };
  engine.notify();
  return a;
}

beforeEach(() => {
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  localStorage.clear();
  engine.party.characters = [];
  engine.combat = { active: false, started: false, round: 1, current: 0, entries: [], rev: 0 };
  engine.fightMode = false;
  engine.ui.partyLoadState = 'pending';
  engine.partyInitDone = false;
  engine.rollsInitDone = false;
  engine.rolls = { hidden: false, entries: [] };
  engine.notify();
});

function renderSheet() {
  return render(<ModalProvider><CharacterSheet charId="c-alice" /></ModalProvider>);
}

describe('CharacterSheet', () => {
  it('renders the header, ability strip and stats tab by default', () => {
    seedSheet();
    renderSheet();
    expect(screen.getAllByText('Alice').length).toBeGreaterThan(0);
    expect(screen.getByText('Ability scores')).toBeInTheDocument();
    expect(screen.getByText('Saving throws')).toBeInTheDocument();
    expect(screen.getByText('Skills')).toBeInTheDocument();
    expect(screen.getByText('Senses')).toBeInTheDocument();
  });

  it('switches tabs without scrolling state loss', () => {
    seedSheet();
    renderSheet();
    fireEvent.click(screen.getByRole('tab', { name: 'Spells' }));
    expect(screen.getByDisplayValue("Hunter's Mark")).toBeInTheDocument();
    expect(screen.getByText('Spellcasting')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Combat' }));
    expect(screen.getByDisplayValue('Longbow')).toBeInTheDocument();
    expect(screen.getByText('Hit points')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Inventory' }));
    expect(screen.getByDisplayValue('Rope')).toBeInTheDocument();
    expect(screen.getByText(/Carrying 5 lb of 180 lb capacity/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Features' }));
    expect(screen.getByText('Second Wind')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Log' }));
    expect(screen.getByText(/Dexterity check/)).toBeInTheDocument();
  });

  it('shows the initiative prompt banner while combat waits on this character', () => {
    seedSheet();
    engine.combat.active = true;
    engine.combat.started = false;
    renderSheet();
    expect(screen.getAllByText('Combat has started — roll initiative!').length).toBeGreaterThan(0);
  });
});
