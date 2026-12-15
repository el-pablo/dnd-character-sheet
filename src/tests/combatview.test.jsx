// CombatView (DM) component smoke tests — verifies the DM view
// renders the turn order, waiting list, Party HP and foe form from
// the engine. Uses the real engine singleton (seeded directly; no
// init(), so no network or timers).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { engine } from '../state/store.js';
import { ModalProvider } from '../components/Modal.jsx';
import CombatView from '../components/CombatView.jsx';
import { newCharacter } from '../lib/characters.js';
import { combatStart, rollInitiative, combatAddManual } from '../actions/combat.js';

function seedParty() {
  const a = newCharacter('Alice');
  a.id = 'c-alice';
  a.abilities.dex = 14;
  const b = newCharacter('Bob');
  b.id = 'c-bob';
  b.abilities.dex = 10;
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
  engine.combat = { entries: [], current: 0, round: 1, active: false, started: false };
  engine.fightMode = false;
  engine.combatIntents = [];
  engine.ui.partyLoadState = 'ready';
  engine.partyInitDone = true;
  engine.rollsInitDone = true;
  engine.rolls = { hidden: false, entries: [] };
  engine.notify();
});

describe('CombatView', () => {
  it('shows Start combat when no encounter is running', () => {
    seedParty();
    render(<ModalProvider><CombatView /></ModalProvider>);
    expect(screen.getByText('⚔ DM Combat')).toBeInTheDocument();
    expect(screen.getByText('⚔ Start combat — players roll their own initiative')).toBeInTheDocument();
    expect(screen.getByText('No combatants yet — start combat, then each player rolls… Add foes below.')).toBeInTheDocument();
    expect(screen.getByText('Party HP')).toBeInTheDocument();
    expect(screen.getByText('Add a foe')).toBeInTheDocument();
  });

  it('starts combat and shows the waiting list', () => {
    seedParty();
    render(<ModalProvider><CombatView /></ModalProvider>);
    fireEvent.click(screen.getByText('⚔ Start combat — players roll their own initiative'));
    expect(screen.getByText('Waiting for initiative')).toBeInTheDocument();
    expect(screen.getByText(/Waiting on: Alice, Bob/)).toBeInTheDocument();
    expect(screen.getAllByText('Roll initiative')).toHaveLength(2);
  });

  it('shows the turn order once everyone has rolled', () => {
    seedParty();
    combatStart(engine);
    rollInitiative(engine, 'c-alice');
    rollInitiative(engine, 'c-bob');
    render(<ModalProvider><CombatView /></ModalProvider>);
    expect(screen.getByText(/Turn order — Round 1/)).toBeInTheDocument();
    expect(screen.getByText('▶ Your turn')).toBeInTheDocument();
    expect(screen.getByText("You're up next")).toBeInTheDocument();
    expect(screen.getByText('Next turn →')).toBeInTheDocument();
  });

  it('adds a foe from the form and shows it in the order', () => {
    seedParty();
    render(<ModalProvider><CombatView /></ModalProvider>);
    fireEvent.change(screen.getByPlaceholderText('Foe name — e.g. Goblin'), { target: { value: 'Goblin' } });
    fireEvent.click(screen.getByText('+ Add foe'));
    expect(screen.getByText('Goblin')).toBeInTheDocument();
    expect(screen.getByText(/\(foe\)/)).toBeInTheDocument();
  });

  it('damages a foe from its HP row', () => {
    seedParty();
    combatAddManual(engine, 'Goblin', 10, { hpMax: 10 });
    render(<ModalProvider><CombatView /></ModalProvider>);
    expect(screen.getByText(/HP 10 \/ 10/)).toBeInTheDocument();
    const amount = screen.getByLabelText('Damage or healing amount for Goblin');
    fireEvent.change(amount, { target: { value: '4' } });
    // The foe's Damage button is the first "Damage" button on the page
    // (the turn-order section renders before the Party HP section).
    fireEvent.click(screen.getAllByText('Damage')[0]);
    expect(screen.getByText(/HP 6 \/ 10/)).toBeInTheDocument();
  });
});
