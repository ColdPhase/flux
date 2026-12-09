import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownerList } from '@flux/contracts';

// A task's owners named in one line, as the Inbox's "Ada and Jonas are waiting for you" says them (#1669, C-89): up to three are all named, with
// more two are named and the rest counted. A count is never "1 more", which would hide a name the line has room for.
test('owners are named in a line: one, two, three, and then two with the rest counted', () => {
  assert.equal(ownerList([]), '');
  assert.equal(ownerList(['Ana']), 'Ana');
  assert.equal(ownerList(['Ana', 'Jonas']), 'Ana and Jonas');
  assert.equal(ownerList(['Ana', 'Jonas', 'Kai']), 'Ana, Jonas and Kai');
  assert.equal(ownerList(['Ana', 'Jonas', 'Kai', 'Lee']), 'Ana, Jonas and 2 more');
  assert.equal(ownerList(['Ana', 'Jonas', 'Kai', 'Lee', 'Mia', 'Noor']), 'Ana, Jonas and 4 more');
});
