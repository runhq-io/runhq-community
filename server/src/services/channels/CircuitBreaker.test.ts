import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CircuitBreaker, CircuitOpenError } from './CircuitBreaker.js';

describe('CircuitBreaker', () => {
  let circuitBreaker: CircuitBreaker;

  beforeEach(() => {
    circuitBreaker = new CircuitBreaker({
      failureThreshold: 3,
      resetTimeout: 100, // 100ms for fast tests
      successThreshold: 2,
      timeout: 1000,
      name: 'test',
    });
  });

  describe('initial state', () => {
    it('should start in CLOSED state', () => {
      expect(circuitBreaker.getState()).toBe('CLOSED');
    });

    it('should allow executions', () => {
      expect(circuitBreaker.canExecute()).toBe(true);
    });
  });

  describe('successful executions', () => {
    it('should execute function and return result', async () => {
      const result = await circuitBreaker.execute(async () => 'success');
      expect(result).toBe('success');
    });

    it('should stay closed on success', async () => {
      await circuitBreaker.execute(async () => 'success');
      expect(circuitBreaker.getState()).toBe('CLOSED');
    });
  });

  describe('failed executions', () => {
    it('should propagate errors', async () => {
      await expect(
        circuitBreaker.execute(async () => {
          throw new Error('test error');
        })
      ).rejects.toThrow('test error');
    });

    it('should open after failure threshold', async () => {
      const fail = async () => {
        throw new Error('fail');
      };

      // 3 failures should open the circuit
      await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      await expect(circuitBreaker.execute(fail)).rejects.toThrow();

      expect(circuitBreaker.getState()).toBe('OPEN');
    });

    it('should reject immediately when open', async () => {
      const fail = async () => {
        throw new Error('fail');
      };

      // Open the circuit
      await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      await expect(circuitBreaker.execute(fail)).rejects.toThrow();

      // Should reject with CircuitOpenError
      await expect(
        circuitBreaker.execute(async () => 'should not execute')
      ).rejects.toThrow(CircuitOpenError);
    });
  });

  describe('recovery', () => {
    it('should transition to HALF_OPEN after reset timeout', async () => {
      const fail = async () => {
        throw new Error('fail');
      };

      // Open the circuit
      for (let i = 0; i < 3; i++) {
        await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      }
      expect(circuitBreaker.getState()).toBe('OPEN');

      // Wait for reset timeout
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Should now be HALF_OPEN
      expect(circuitBreaker.getState()).toBe('HALF_OPEN');
      expect(circuitBreaker.canExecute()).toBe(true);
    });

    it('should close after successful requests in HALF_OPEN', async () => {
      const fail = async () => {
        throw new Error('fail');
      };

      // Open the circuit
      for (let i = 0; i < 3; i++) {
        await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      }

      // Wait for reset timeout
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Successful requests in HALF_OPEN (need successThreshold = 2)
      await circuitBreaker.execute(async () => 'success');
      await circuitBreaker.execute(async () => 'success');

      expect(circuitBreaker.getState()).toBe('CLOSED');
    });

    it('should reopen on failure in HALF_OPEN', async () => {
      const fail = async () => {
        throw new Error('fail');
      };

      // Open the circuit
      for (let i = 0; i < 3; i++) {
        await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      }

      // Wait for reset timeout
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(circuitBreaker.getState()).toBe('HALF_OPEN');

      // Failure in HALF_OPEN should reopen
      await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      expect(circuitBreaker.getState()).toBe('OPEN');
    });
  });

  describe('timeout', () => {
    it('should timeout slow operations', async () => {
      const slowCircuitBreaker = new CircuitBreaker({
        failureThreshold: 5,
        resetTimeout: 1000,
        successThreshold: 2,
        timeout: 50, // 50ms timeout
        name: 'slow-test',
      });

      const slowOperation = async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return 'done';
      };

      await expect(slowCircuitBreaker.execute(slowOperation)).rejects.toThrow('timed out');
    });
  });

  describe('getStats', () => {
    it('should track statistics correctly', async () => {
      const fail = async () => {
        throw new Error('fail');
      };

      await circuitBreaker.execute(async () => 'success');
      await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      await circuitBreaker.execute(async () => 'success');

      const stats = circuitBreaker.getStats();
      expect(stats.totalRequests).toBe(3);
      expect(stats.totalSuccesses).toBe(2);
      expect(stats.totalFailures).toBe(1);
      expect(stats.state).toBe('CLOSED');
    });
  });

  describe('forceState', () => {
    it('should allow forcing state to CLOSED', async () => {
      const fail = async () => {
        throw new Error('fail');
      };

      // Open the circuit
      for (let i = 0; i < 3; i++) {
        await expect(circuitBreaker.execute(fail)).rejects.toThrow();
      }
      expect(circuitBreaker.getState()).toBe('OPEN');

      // Force to CLOSED
      circuitBreaker.forceState('CLOSED');
      expect(circuitBreaker.getState()).toBe('CLOSED');
      expect(circuitBreaker.canExecute()).toBe(true);
    });
  });
});
