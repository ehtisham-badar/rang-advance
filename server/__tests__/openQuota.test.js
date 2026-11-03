import { registerSocketHandlers } from '../socketHandlers.js';
import { createRoom, deleteRoom, getRoom, joinRoom } from '../rooms.js';

function createMockSocket(socketId) {
    const handlers = new Map();
    const emitted = [];
    return {
        id: socketId,
        data: {},
        rooms: new Set([socketId]),
        emitted,
        join(roomCode) {
            this.rooms.add(roomCode);
        },
        on(event, handler) {
            handlers.set(event, handler);
        },
        emit(event, payload) {
            emitted.push({ event, payload });
        },
        receive(event, payload) {
            emitted.length = 0;
            handlers.get(event)(payload);
            return emitted.filter((entry) => entry.event === 'error');
        },
    };
}

describe.each([0, 1])('independent Open allowances with batter at seat %i', (batterIndex) => {
    let room;
    let sockets;
    let battingPartnerIndex;
    let defenderIndices;
    let io;
    let broadcasts;

    beforeEach(() => {
        const { roomCode } = createRoom('P0', 's0');
        for (let index = 1; index < 4; index += 1) {
            joinRoom(roomCode, `P${index}`, `s${index}`, null);
        }
        room = getRoom(roomCode);
        broadcasts = [];
        io = {
            to(target) {
                return {
                    except() { return this; },
                    emit(event, payload) { broadcasts.push({ target, event, payload }); },
                };
            },
        };
        sockets = room.players.map((player) => {
            const socket = createMockSocket(player.socketId);
            socket.data.roomCode = roomCode;
            socket.join(roomCode);
            registerSocketHandlers(io, socket);
            return socket;
        });

        // Start through the real batter-selection/dealing path so the test
        // does not depend on how Open counters are represented internally.
        room.phase = 'batter_select';
        room.tossWinnerId = room.players[0].id;
        expect(sockets[0].receive('select_batter', {
            roomCode,
            targetPlayerId: room.players[batterIndex].id,
        })).toEqual([]);
        battingPartnerIndex = (batterIndex + 2) % 4;
        defenderIndices = [(batterIndex + 1) % 4, (batterIndex + 3) % 4];
    });

    afterEach(() => {
        deleteRoom(room.roomCode);
    });

    function declareOpen(playerIndex) {
        // Isolate the quota rule by placing the caller at an otherwise legal
        // Turn 1 opportunity, before that player has played a card.
        room.currentPlayerIndex = playerIndex;
        return sockets[playerIndex].receive('declare_open', {
            roomCode: room.roomCode,
            trumpSuit: 'S',
        });
    }

    function expectOpenAccepted(playerIndex) {
        expect(declareOpen(playerIndex)).toEqual([]);
        expect(room.openMode).toBe(true);
        expect(room.openDeclaredByPlayerId).toBe(room.players[playerIndex].id);
    }

    function advanceRound() {
        // Skip unrelated trick scoring; exercise the real round-advance and
        // redeal handlers while retaining this batter's accumulated usage.
        finishRound();
        expect(room.currentBatterIndex).toBe(batterIndex);
        expect(room.phase).toBe('open_window');
    }

    function finishRound() {
        room.phase = 'round_end';
        room.batterRoundsPlayed += 1;
        for (const socket of sockets) {
            expect(socket.receive('ready_next_round', { roomCode: room.roomCode })).toEqual([]);
        }
    }

    function latestGameState(socketId = sockets[0].id) {
        return broadcasts.filter((entry) => entry.target === socketId && entry.event === 'game_state').at(-1)?.payload;
    }

    test('three defender Opens still leave all three Opens available to the trump-making team', () => {
        for (let call = 0; call < 3; call += 1) {
            // Both defenders share their own team's allowance.
            expectOpenAccepted(defenderIndices[call % 2]);
            advanceRound();
        }

        expect(room.currentRound).toBe(4);
        expect(declareOpen(defenderIndices[1])).toEqual([
            { event: 'error', payload: { code: 'INVALID_ACTION', message: 'Cannot declare open' } },
        ]);
        expect(room.openMode).toBe(false);

        for (let call = 0; call < 3; call += 1) {
            expectOpenAccepted(battingPartnerIndex);
            if (call < 2) advanceRound();
        }
        expect(room.currentRound).toBe(6);
    });

    test('the trump-making team cannot call a fourth Open after using three across rounds', () => {
        // One defender Open provides the existing extra round for this batter.
        expectOpenAccepted(defenderIndices[0]);
        advanceRound();

        for (let call = 0; call < 3; call += 1) {
            expectOpenAccepted(battingPartnerIndex);
            if (call < 2) advanceRound();
        }

        // A legal reshuffle creates another Open opportunity in the same
        // batter's game; it must not replenish either team's allowance.
        room.players[battingPartnerIndex].hand = [{ suit: 'H', value: 2, id: 'H-2' }];
        expect(sockets[battingPartnerIndex].receive('request_reshuffle', {
            roomCode: room.roomCode,
        })).toEqual([]);
        expect(room.currentBatterIndex).toBe(batterIndex);
        expect(room.currentRound).toBe(4);
        expect(room.openMode).toBe(false);

        expect(declareOpen(battingPartnerIndex)).toEqual([
            { event: 'error', payload: { code: 'INVALID_ACTION', message: 'Cannot declare open' } },
        ]);
        expect(room.openMode).toBe(false);
        expectOpenAccepted(defenderIndices[1]);
    });

    test('trump-making team Opens do not add extra rounds', () => {
        for (let call = 0; call < 3; call += 1) {
            expectOpenAccepted(battingPartnerIndex);
            expect(room.openCountForBatter).toBe(0);
            if (call < 2) advanceRound();
        }

        finishRound();
        expect(room.currentBatterIndex).toBe((batterIndex + 1) % 4);
        expect(room.currentRound).toBe(1);
        expect(room.openCountsByTeam).toEqual([0, 0]);
    });

    test('only defender Opens extend the game and both allowances reset for the next batter', () => {
        expectOpenAccepted(defenderIndices[0]);
        advanceRound();
        expectOpenAccepted(battingPartnerIndex);
        expect(room.openCountsByTeam).toEqual([1, 1]);
        expect(room.openCountForBatter).toBe(1);

        advanceRound();
        advanceRound();
        expect(room.currentRound).toBe(4);
        expect(room.openCountsByTeam).toEqual([1, 1]);
        finishRound();

        expect(room.currentBatterIndex).toBe((batterIndex + 1) % 4);
        expect(room.battersCompleted).toBe(1);
        expect(room.currentRound).toBe(1);
        expect(room.batterRoundsPlayed).toBe(0);
        expect(room.openCountForBatter).toBe(0);
        expect(room.openCountsByTeam).toEqual([0, 0]);
        expect(latestGameState().openCountsByTeam).toEqual([0, 0]);
        // The previous batter is now a defender and may use the new allowance.
        expectOpenAccepted(batterIndex);
    });

    test('a fresh batter selection resets both allowances', () => {
        expectOpenAccepted(defenderIndices[0]);
        advanceRound();
        expectOpenAccepted(battingPartnerIndex);
        expect(room.openCountsByTeam).toEqual([1, 1]);

        room.phase = 'batter_select';
        expect(sockets[0].receive('select_batter', {
            roomCode: room.roomCode,
            targetPlayerId: room.players[batterIndex].id,
        })).toEqual([]);

        expect(room.openCountsByTeam).toEqual([0, 0]);
        expect(room.openCountForBatter).toBe(0);
        expect(room.currentRound).toBe(1);
        expect(latestGameState().openCountsByTeam).toEqual([0, 0]);
        expectOpenAccepted(battingPartnerIndex);
    });

    test('rejected declarations do not consume either allowance', () => {
        // Wrong turn is rejected by validation, invalid suit by execution.
        expect(sockets[battingPartnerIndex].receive('declare_open', {
            roomCode: room.roomCode,
            trumpSuit: 'S',
        })).toEqual([
            { event: 'error', payload: { code: 'WRONG_TURN', message: 'Cannot declare open' } },
        ]);
        room.currentPlayerIndex = battingPartnerIndex;
        expect(sockets[battingPartnerIndex].receive('declare_open', {
            roomCode: room.roomCode,
            trumpSuit: 'invalid',
        })).toEqual([
            { event: 'error', payload: { code: 'INVALID_ACTION', message: 'Cannot execute open' } },
        ]);
        expect(room.openCountsByTeam).toEqual([0, 0]);
        expect(room.openCountForBatter).toBe(0);
        expect(room.openMode).toBe(false);

        expectOpenAccepted(battingPartnerIndex);
        const counts = [...room.openCountsByTeam];
        expect(declareOpen(defenderIndices[0])).toEqual([
            { event: 'error', payload: { code: 'INVALID_ACTION', message: 'Cannot declare open' } },
        ]);
        expect(room.openCountsByTeam).toEqual(counts);
        expect(room.openCountForBatter).toBe(0);
    });

    test('an exhausted team can Double-Open without consuming either allowance or adding a round', () => {
        for (let call = 0; call < 3; call += 1) {
            expectOpenAccepted(defenderIndices[call % 2]);
            advanceRound();
        }
        expectOpenAccepted(battingPartnerIndex);
        const counts = [...room.openCountsByTeam];

        room.currentPlayerIndex = defenderIndices[0];
        expect(sockets[defenderIndices[0]].receive('declare_double_open', {
            roomCode: room.roomCode,
            trumpSuit: 'H',
        })).toEqual([]);

        expect(room.doubleOpenMode).toBe(true);
        expect(room.doubleOpenDeclaredByPlayerId).toBe(room.players[defenderIndices[0]].id);
        expect(room.openCountsByTeam).toEqual(counts);
        expect(room.openCountForBatter).toBe(3);
        expect(latestGameState().openCountsByTeam).toEqual(counts);
    });

    test('game state retains both allowances when a player reconnects', () => {
        expectOpenAccepted(defenderIndices[0]);
        advanceRound();
        expectOpenAccepted(battingPartnerIndex);
        expect(latestGameState().openCountsByTeam).toEqual([1, 1]);

        const player = room.players[battingPartnerIndex];
        expect(sockets[battingPartnerIndex].receive('disconnect', 'transport close')).toEqual([]);
        expect(room.phase).toBe('waiting_for_reconnect');
        const reconnectedSocket = createMockSocket('reconnected-socket');
        registerSocketHandlers(io, reconnectedSocket);
        expect(reconnectedSocket.receive('join_room', {
            roomCode: room.roomCode,
            playerName: player.name,
            playerId: player.id,
        })).toEqual([]);

        expect(room.phase).toBe('open_window');
        expect(room.openCountsByTeam).toEqual([1, 1]);
        expect(room.openCountForBatter).toBe(1);
        expect(latestGameState(reconnectedSocket.id).openCountsByTeam).toEqual([1, 1]);
        expect(latestGameState(reconnectedSocket.id).openCountForBatter).toBe(1);
    });
});
