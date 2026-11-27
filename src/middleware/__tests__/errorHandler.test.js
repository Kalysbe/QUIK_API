import { jest } from '@jest/globals';
import { errorHandler, notFoundHandler } from '../errorHandler.js';
import logger from '../../utils/logger.js';

describe('Error Handler', () => {
  let req, res, next;

  beforeEach(() => {
    // ESM: jest.mock модуля не работает — подменяем методы логгера
    jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    req = {
      method: 'GET',
      url: '/api/test',
      ip: '127.0.0.1',
      body: {},
      params: {},
      query: {}
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn()
    };
    next = jest.fn();
  });

  test('should handle generic error', () => {
    const error = new Error('Test error');
    errorHandler(error, req, res, next);
    
    expect(logger.error).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      message: 'Test error',
      error: 'Error'
    });
  });

  test('should handle error with status code', () => {
    const error = new Error('Not found');
    error.statusCode = 404;
    errorHandler(error, req, res, next);
    
    expect(res.status).toHaveBeenCalledWith(404);
  });

  test.each(['production', 'development'])('does not expose stack trace by default (%s)', (env) => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = env;

    const error = new Error('Test error');
    errorHandler(error, req, res, next);

    expect(res.json.mock.calls.at(-1)[0]).not.toHaveProperty('stack');

    process.env.NODE_ENV = originalEnv;
  });

  test('includes stack trace only with EXPOSE_ERROR_STACK=true outside production', () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    process.env.EXPOSE_ERROR_STACK = 'true';

    const error = new Error('Test error');
    errorHandler(error, req, res, next);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ stack: expect.any(String) }));

    process.env.NODE_ENV = originalEnv;
    delete process.env.EXPOSE_ERROR_STACK;
  });

  test('should handle ValidationError', () => {
    const error = new Error('Validation error');
    error.name = 'ValidationError';
    error.details = [{ field: 'test', message: 'Invalid' }];
    errorHandler(error, req, res, next);
    
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'VALIDATION_ERROR',
        details: expect.any(Array)
      })
    );
  });
});

describe('Not Found Handler', () => {
  let req, res, next;

  beforeEach(() => {
    req = {
      method: 'GET',
      url: '/api/unknown'
    };
    res = {};
    next = jest.fn();
  });

  test('should create 404 error and call next', () => {
    notFoundHandler(req, res, next);
    
    expect(next).toHaveBeenCalled();
    const error = next.mock.calls[0][0];
    expect(error.statusCode).toBe(404);
    expect(error.message).toContain('Route not found');
  });
});

