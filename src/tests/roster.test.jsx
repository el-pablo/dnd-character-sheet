// Roster component smoke tests — verifies the React tree mounts and
// renders party data from the engine. Uses the real engine singleton
// (seeded directly; no init(), so no network or timers).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { engine } from '../state/store.js';
import { ModalProvider } from '../components/Modal.jsx';
import Roster from '../components/Roster.jsx';
import { newCharacter } from '../lib/characters.js';

function seedParty() {
  const a = newCharacter('Alice');
  a.id = 'c-alice';
  a.level = 5;
  a.race = 'Elf';
  a.className = 'Ranger';
  a.hp = { current: 28, max: 38, temp: 0 };
  a.ac = 15;
  const b = newCharacter('Bob');
  b.id = 'c-bob';
  b.level = 3;
  b.race = 'Dwarf';
  b.className = 'Fighter';
  b.hp = { current: 10, max: 32, temp: 4 };
  b.conditions = ['Poisoned'];
  engine.party.characters = [a, b];
  engine.ui.partyLoadState = 'ready';
  engine.partyInitDone = true;
  engine.rollsInitDone = true;
  engine.rolls = { hidden: false, entries: [] };
}

beforeEach(() => {
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  localStorage.clear();
  engine.party.characters = [];
  engine.ui.partyLoadState = 'pending';
  engine.partyInitDone = false;
  engine.rollsInitDone = false;
  engine.rolls = { hidden: false, entries: [] };
  engine.notify();
});

describe('Roster', () => {
  it('shows the loading gate while the party is still loading', () => {
    render(<ModalProvider><Roster /></ModalProvider>);
    expect(screen.getByText('Loading your party…')).toBeInTheDocument();
  });

  it('renders character cards with HP, AC and conditions', () => {
    seedParty();
    render(<ModalProvider><Roster /></ModalProvider>);
    expect(screen.getByText('Party Roster')).toBeInTheDocument();
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
    expect(screen.getByText(/HP 28 \/ 38/)).toBeInTheDocument();
    expect(screen.getByText(/HP 10 \/ 32/)).toBeInTheDocument();
    expect(screen.getByText('AC 15')).toBeInTheDocument();
    expect(screen.getByText('Poisoned')).toBeInTheDocument();
    expect(screen.getByText('Party dice log')).toBeInTheDocument();
    expect(screen.getByText('No rolls yet — the next roll anyone makes shows up here.')).toBeInTheDocument();
  });

  it('shows the empty state once loading is done with no characters', () => {
    engine.ui.partyLoadState = 'ready';
    engine.partyInitDone = true;
    engine.rollsInitDone = true;
    render(<ModalProvider><Roster /></ModalProvider>);
    expect(screen.getByText('No heroes yet')).toBeInTheDocument();
  });

  it('duplicate adds a copy to the roster', () => {
    seedParty();
    render(<ModalProvider><Roster /></ModalProvider>);
    const dupButtons = screen.getAllByText('Duplicate');
    fireEvent.click(dupButtons[0]);
    expect(engine.party.characters).toHaveLength(3);
    expect(engine.party.characters[2].name).toBe('Alice (copy)');
    expect(screen.getByText('Alice (copy)')).toBeInTheDocument();
  });
});
