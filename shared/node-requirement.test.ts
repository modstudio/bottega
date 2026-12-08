import { expect, test } from 'bun:test'
import {
  MINIMUM_DEPENDENCY_CRUISER_NODE_MAJOR,
  nodeVersionMajor,
  nodeVersionMeetsMajor,
  nodeVersionMeetsMinimum,
} from './node-requirement.ts'

test('parses Node versions and compares caller-supplied minimums', () => {
  expect(nodeVersionMajor('v20.18.0')).toBe(20)
  expect(nodeVersionMajor(' 24.0.0 ')).toBe(24)
  expect(nodeVersionMajor('unknown')).toBeNull()
  expect(nodeVersionMeetsMajor('v20.18.0', 20)).toBe(true)
  expect(nodeVersionMeetsMajor('v18.20.0', 20)).toBe(false)
  expect(nodeVersionMeetsMajor('unknown', 20)).toBeNull()
})

test('the dependency-cruiser comparison keeps its existing minimum', () => {
  expect(nodeVersionMeetsMinimum(`v${MINIMUM_DEPENDENCY_CRUISER_NODE_MAJOR}.0.0`)).toBe(true)
  expect(nodeVersionMeetsMinimum(`v${MINIMUM_DEPENDENCY_CRUISER_NODE_MAJOR - 1}.0.0`)).toBe(false)
})
