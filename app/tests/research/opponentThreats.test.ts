import { describe, expect, it } from 'vitest';
import { opponentThreats } from '../../src/domain/opponentThreats';

describe('opponent threats', () => {
  it('describes a real capture and check, and labels a valid if-pass position separately', () => {
    const board = '5k2/8/8/8/1b6/2R5/8/4K3';
    const report = opponentThreats(`${board} b - - 0 1`, 'WHITE');
    expect(report).toMatchObject({ turn: 'BLACK', attacker: 'BLACK', basis: 'TURN' });
    expect(report.moves).toContainEqual({ uci: 'b4c3', san: 'Bxc3+', capture: { role: 'rook', square: 'c3' }, check: 'CHECK' });
    const hypothetical = opponentThreats(`${board} w - - 0 1`, 'WHITE');
    expect(hypothetical).toMatchObject({ turn: 'WHITE', attacker: 'BLACK', basis: 'IF_PASS' });
    expect(hypothetical.moves).toContainEqual(report.moves.find(({ uci }) => uci === 'b4c3'));
  });

  it('shows a legal answer to check and refuses to pass when the defender is checked', () => {
    const fen = '4k3/4R3/8/8/8/8/8/4K3 b - - 0 1';
    expect(opponentThreats(fen, 'WHITE').moves.some(({ uci }) => uci === 'e8e7')).toBe(true);
    expect(opponentThreats(fen, 'BLACK')).toMatchObject({ basis: 'IN_CHECK', moves: [] });
  });

  it('excludes a pinned knight capture and captures that expose the moving king', () => {
    const pinned = '4k3/4n3/8/5Q2/8/8/4R3/4K3 b - - 0 1';
    expect(opponentThreats(pinned, 'WHITE').moves.some(({ uci }) => uci === 'e7f5')).toBe(false);
    const pinnedEp = '4k3/8/8/r4pPK/8/8/8/8 w - f6 0 10';
    expect(opponentThreats(pinnedEp, 'BLACK').moves.some(({ uci }) => uci === 'g5f6')).toBe(false);
  });

  it('names the actual en passant victim square and only uses the actual turn’s right', () => {
    const fen = '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 12';
    expect(opponentThreats(fen, 'BLACK').moves).toContainEqual({ uci: 'e5d6', san: 'exd6', capture: { role: 'pawn', square: 'd5' }, check: null });
    expect(opponentThreats(fen, 'WHITE')).toMatchObject({ basis: 'IF_PASS', moves: [] });
  });

  it('prioritizes immediate checkmate and uses standard castling coordinates', () => {
    const report = opponentThreats('6k1/5ppp/8/8/8/8/5PPP/Q2R2K1 w - - 0 1', 'BLACK');
    expect(report.moves).toContainEqual({ uci: 'a1g7', san: 'Qxg7+', capture: { role: 'pawn', square: 'g7' }, check: 'CHECK' });
    expect(report.moves).toContainEqual({ uci: 'd1d8', san: 'Rd8#', capture: null, check: 'MATE' });
    expect(report.moves[0]?.check).toBe('MATE');
    const castle = opponentThreats('5k2/8/8/8/8/8/8/4K2R w K - 0 1', 'BLACK');
    expect(castle.moves).toContainEqual({ uci: 'e1g1', san: 'O-O+', capture: null, check: 'CHECK' });
  });

  it('shows no threats in terminal positions and rejects an invalid side-to-move setup', () => {
    expect(opponentThreats('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1', 'BLACK')).toMatchObject({ basis: 'TERMINAL', moves: [] });
    expect(opponentThreats('7k/6Q1/6K1/8/8/8/8/8 w - - 0 1', 'BLACK')).toMatchObject({ basis: 'UNAVAILABLE', moves: [] });
  });
});
