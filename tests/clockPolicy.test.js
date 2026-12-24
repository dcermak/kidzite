import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const ruleFile = new URL('../system_files/usr/share/polkit-1/rules.d/00-kidlock-timedate.rules', import.meta.url);
const denied = Symbol('polkit.Result.NO');
let rule;
runInNewContext(readFileSync(ruleFile, 'utf8'), {
    polkit: {addRule: callback => { rule = callback; }, Result: {NO: denied}},
}, {filename: ruleFile.pathname});

const child = {user: 'child', isInGroup: () => false};
const parent = {user: 'parent', isInGroup: group => group === 'wheel'};
const root = {user: 'root', isInGroup: () => false};

for (const name of ['set-time', 'set-timezone', 'set-local-rtc', 'set-ntp']) {
    const action = {id: `org.freedesktop.timedate1.${name}`};
    test(`denies ${name} to the child and defers to normal policy for administrators`, () => {
        assert.equal(rule(action, child), denied);
        assert.equal(rule(action, parent), undefined);
        assert.equal(rule(action, root), undefined);
    });
}

test('defers to normal policy for unrelated actions', () => {
    assert.equal(rule({id: 'org.freedesktop.login1.suspend'}, child), undefined);
});
