import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { GameProvider } from '../../context/GameContext';
import { GameScreen } from './GameScreen';

const socket = vi.hoisted(() => ({
  handlers: new Map<string, (data: any) => void>(),
  on: vi.fn(),
  emit: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock('socket.io-client', () => ({ io: () => socket }));

beforeEach(() => {
  vi.clearAllMocks();
  socket.handlers.clear();
  socket.on.mockImplementation((event: string, handler: (data: any) => void) => {
    socket.handlers.set(event, handler);
    return socket;
  });
  sessionStorage.clear();
});

const players = Array.from({ length: 4 }, (_, playerIndex) => ({
  id: `p${playerIndex}`,
  name: `Player ${playerIndex + 1}`,
  teamIndex: playerIndex % 2,
  playerIndex,
  connected: true,
}));

function receive(event: string, data: Record<string, unknown>) {
  act(() => {
    const handler = socket.handlers.get(event);
    if (!handler) throw new Error(`Missing socket handler: ${event}`);
    handler(data);
  });
}

function renderGame(playerIndex: number, batterIndex: number, overrides: Record<string, unknown> = {}) {
  render(<GameProvider><GameScreen /></GameProvider>);
  receive('joined_room', { roomCode: 'ROOM01', playerId: `p${playerIndex}` });
  receive('game_state', {
    phase: 'open_window',
    players,
    currentPlayerIndex: playerIndex,
    currentBatterIndex: batterIndex,
    currentTurn: 1,
    openMode: false,
    doubleOpenMode: false,
    trumpRevealed: false,
    ...overrides,
  });
}

describe.each([
  { label: 'Team 1 trump-making teammate', playerIndex: 2, batterIndex: 0, teamIndex: 0 },
  { label: 'Team 2 defenders', playerIndex: 1, batterIndex: 0, teamIndex: 1 },
  { label: 'Team 2 trump-making teammate', playerIndex: 3, batterIndex: 1, teamIndex: 1 },
  { label: 'Team 1 defenders', playerIndex: 2, batterIndex: 1, teamIndex: 0 },
])('$label Open allowance', ({ playerIndex, batterIndex, teamIndex }) => {
  test('hides Declare Open when this team has used three Opens', () => {
    const counts = [0, 0];
    counts[teamIndex] = 3;
    renderGame(playerIndex, batterIndex, { openCountsByTeam: counts });

    expect(screen.queryByRole('button', { name: 'Declare Open' })).not.toBeInTheDocument();
    expect(socket.emit).not.toHaveBeenCalledWith('declare_open', expect.anything());
  });

  test('allows its third Open even when the other team has exhausted its allowance', () => {
    const counts = [3, 3];
    counts[teamIndex] = 2;
    renderGame(playerIndex, batterIndex, {
      openCountsByTeam: counts,
      openCountForBatter: counts[1 - (batterIndex % 2)],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Declare Open' }));
    fireEvent.click(screen.getByRole('button', { name: /Hearts/i }));

    expect(socket.emit).toHaveBeenCalledWith('declare_open', { roomCode: 'ROOM01', trumpSuit: 'H' });
  });

  test('still allows Double Open when both ordinary Open allowances are exhausted', () => {
    renderGame(playerIndex, batterIndex, {
      openCountsByTeam: [3, 3],
      openCountForBatter: 3,
      openMode: true,
      openDeclaredByTeam: 1 - teamIndex,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Declare Double Open' }));
    fireEvent.click(screen.getByRole('button', { name: /Spades/i }));

    expect(socket.emit).toHaveBeenCalledWith('declare_double_open', { roomCode: 'ROOM01', trumpSuit: 'S' });
    expect(socket.emit).not.toHaveBeenCalledWith('declare_open', expect.anything());
  });
});

test('merges quota updates, preserves them on partial updates, and accepts the next batter reset', () => {
  renderGame(1, 0);
  expect(screen.getByRole('button', { name: 'Declare Open' })).toBeEnabled();

  receive('game_state', { openCountsByTeam: [1, 2] });
  expect(screen.getByRole('button', { name: 'Declare Open' })).toBeEnabled();

  receive('game_state', { openCountsByTeam: [1, 3] });
  expect(screen.queryByRole('button', { name: 'Declare Open' })).not.toBeInTheDocument();

  receive('game_state', { currentRound: 3 });
  expect(screen.queryByRole('button', { name: 'Declare Open' })).not.toBeInTheDocument();

  receive('game_state', { currentBatterIndex: 2, currentRound: 1, openCountsByTeam: [0, 0] });
  expect(screen.getByRole('button', { name: 'Declare Open' })).toBeEnabled();
});
