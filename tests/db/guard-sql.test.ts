/**
 * Unit test for the statement guard of the database harness (rule u, card
 * FIX-DB review round 1 / rule j): `guardTestSql` is a pure function, so this
 * file needs no socket and no DATABASE_URL and touches nothing on the server.
 */
import { expect, it } from 'vitest';
import { guardTestSql } from './helpers.js';

it('rejects CREATE DATABASE statements', () => {
  expect(() => guardTestSql('create database x')).toThrow(/never create or drop databases/);
});

it('rejects DROP DATABASE in any spelling and whitespace layout', () => {
  expect(() => guardTestSql('DROP  DATABASE y')).toThrow(/never create or drop databases/);
});

it('allows the schema statements of the isolation harness', () => {
  expect(() => guardTestSql('create schema test_1_ab')).not.toThrow();
  expect(() => guardTestSql('drop schema if exists x cascade')).not.toThrow();
});
