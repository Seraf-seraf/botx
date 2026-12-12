package economy

import "testing"

func TestSettingsValidation(t *testing.T) {
	for _, key := range []string{"score", "price", "strategy", "balanceMinor", "other"} {
		if validSetting(key, "1") {
			t.Fatal(key)
		}
	}
	for key, v := range map[string]string{"sellRate": "101", "buyRate": "-1", "startMinor": "1.0", "transferLimitMinor": "-1", "issueUser": "yes", "rewardPeriodSeconds": "0"} {
		if validSetting(key, v) {
			t.Fatal(key)
		}
	}
	for key, v := range map[string]string{"sellRate": "100", "buyRate": "120", "transferRate": "0", "startMinor": "0", "issueUser": "false"} {
		if !validSetting(key, v) {
			t.Fatal(key)
		}
	}
}
