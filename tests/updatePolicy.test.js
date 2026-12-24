import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

const rulesDir = new URL('../system_files/usr/share/polkit-1/rules.d/', import.meta.url);
const units = ['uupd.service', 'uupd-manual.service'];
const manageUnits = 'org.freedesktop.systemd1.manage-units';
const manageUnitFiles = 'org.freedesktop.systemd1.manage-unit-files';
const Result = {NO: 'no', AUTH_ADMIN: 'auth_admin', YES: 'yes'};
const root = {user: 'root', isInGroup: () => false};
const child = {user: 'child', isInGroup: () => false};
const parent = {user: 'parent', isInGroup: group => group === 'wheel'};
const action = (id, unit, verb) => ({id, lookup: key => ({unit, verb})[key]});
const rules = [];

// Model polkit's filename order and the vendor rule still present on the image.
const names = ['00-kidlock-uupd.rules', '99-kidlock-systemd-no-retain.rules', 'uupd.rules'];
for (const name of names.sort()) {
    if (name === 'uupd.rules') {
        rules.push(request => {
            if (request.id === manageUnits && units.includes(request.lookup('unit')))
                return Result.YES;
        });
    } else {
        runInNewContext(readFileSync(new URL(name, rulesDir), 'utf8'), {
            polkit: {addRule: rule => rules.push(rule), Result},
        }, {filename: name});
    }
}

function authorize(request, subject) {
    for (const rule of rules) {
        const result = rule(request, subject);
        if (result !== undefined)
            return result;
    }
}

for (const unit of units) {
    test(`${unit} denies standard users and requires fresh admin authentication`, () => {
        for (const verb of ['start', 'stop', 'restart']) {
            const request = action(manageUnits, unit, verb);
            assert.equal(authorize(request, child), Result.NO, verb);
            assert.equal(authorize(request, parent), Result.AUTH_ADMIN, verb);
        }
    });
}

test('does not retain default authorizations that also cover update services', () => {
    for (const id of [manageUnits, manageUnitFiles]) {
        const request = action(id, 'other.service');
        assert.equal(authorize(request, child), Result.AUTH_ADMIN);
        assert.equal(authorize(request, parent), Result.AUTH_ADMIN);
        assert.equal(authorize(request, root), undefined);
    }
});

test('leaves unrelated polkit actions alone', () => {
    assert.equal(authorize(action('org.freedesktop.login1.suspend'), child), undefined);
});
